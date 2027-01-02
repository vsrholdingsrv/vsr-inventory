import { describe, it, expect } from 'vitest';
import { mergeStripRows } from '../src/vision';
import { supplementInvoiceLines } from '../src/invoice';
describe('strip line extraction prices', () => {
  it('keeps cleaner overlap row and dedupes garbled price variant', () => {
    const a = ['UNITED CUSTOM DISTRIBUTION', '123456789012 COKE 12OZ $24.8O', '234567890123 PEPSI 12OZ $30.00'];
    const b = ['123456789012 COKE 12OZ $24.80', '234567890123 PEPSI 12OZ $30.00', '345678901234 SPRITE 12OZ $28.50'];
    const out = mergeStripRows([a, b]);
    expect(out).toContain('123456789012 COKE 12OZ $24.80');
    expect(out.filter((r) => r.includes('COKE'))).toHaveLength(1);
    expect(out).toHaveLength(4);
  });
  it('corrects wrong primary prices from strip extras toward total', () => {
    const primary = [
      { name: 'COKE 12OZ CASE', qty: 1, unitCostCents: 12400, lineTotalCents: 12400 },
      { name: 'PEPSI 12OZ CASE', qty: 1, unitCostCents: 12400, lineTotalCents: 12400 },
    ];
    const extra = [
      { name: 'COKE 12OZ CASE', qty: 10, unitCostCents: 18000, lineTotalCents: 180000 },
      { name: 'PEPSI 12OZ CASE', qty: 10, unitCostCents: 179414, lineTotalCents: 179414 },
    ];
    const out = supplementInvoiceLines(primary as any, extra as any, { invoiceTotalCents: 359414 });
    const net = out.reduce((a: number, l: any) => a + (l.lineTotalCents || 0) - (l.discountCents || 0), 0);
    expect(out).toHaveLength(2);
    expect(net).toBe(359414);
  });
});
