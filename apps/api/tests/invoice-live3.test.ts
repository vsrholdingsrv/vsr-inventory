import { describe, expect, it } from 'vitest';
import { cleanInvoiceLines, extractInvoiceHeader, mergeInvoiceHeader, mergeParsedHeader, shouldUseVisionCandidate, supplementInvoiceLines } from '../src/invoice.js';

describe('live scan regressions (United / 7-Eleven / Sam)', () => {
  it('United: supplement candidate duplicates do not re-add primary rows', () => {
    const primary = [
      { name: 'COCA COLA 12PK', barcode: '049000050103', qty: 10, unitCostCents: 899, lineTotalCents: 8990 },
      { name: 'LAYS CHIPS', barcode: '028400064057', qty: 5, unitCostCents: 399, lineTotalCents: 1995 },
    ];
    const extra = [
      { name: 'COCA-COLA 12 PACK', barcode: '049000050103', qty: 1, unitCostCents: 8990, lineTotalCents: 8990 },
      { name: 'LAYS CHIPS', qty: 1, unitCostCents: 1995, lineTotalCents: 1995 },
      { name: 'NEW ITEM', barcode: '123456789012', qty: 2, unitCostCents: 100, lineTotalCents: 200 },
    ];
    const out = supplementInvoiceLines(primary as any, extra as any, { invoiceTotalCents: 359414 });
    expect(out.map((l: any) => l.name)).toEqual(['COCA COLA 12PK', 'LAYS CHIPS', 'NEW ITEM']);
  });

  it('7-Eleven: sparse garbage vision candidate does not replace fuller read', () => {
    expect(shouldUseVisionCandidate(100, 20, 10, 4, '7-ELEVEN exception')).toBe(false);
    expect(shouldUseVisionCandidate(100, 20, 90, 18, '7-ELEVEN')).toBe(true);
    expect(mergeParsedHeader({ supplier: '7-Eleven', invoiceNumber: '123', totalCents: 5000, lines: [1] }, { supplier: null, invoiceNumber: null, totalCents: undefined, lines: [] } as any))
      .toMatchObject({ supplier: '7-Eleven', invoiceNumber: '123', totalCents: 5000 });
  });

  it('Sam: savings are discounts, INST/VISA junk dropped, summary savings not double-counted', () => {
    const out = cleanInvoiceLines([
      { name: 'ITEM A', qty: 1, unitCostCents: 118779, lineTotalCents: 118779 },
      { name: 'INST SV', qty: 1, unitCostCents: 1000, lineTotalCents: 1000 },
      { name: 'INST SV', qty: 1, unitCostCents: 2000, lineTotalCents: 2000 },
      { name: 'INSTANT SAVINGS', qty: 1, unitCostCents: 3000, lineTotalCents: 3000 },
      { name: 'TOTAL SAVINGS', qty: 1, unitCostCents: 3000, lineTotalCents: 3000 },
      { name: 'VISA ****1234', qty: 1, unitCostCents: 115779, lineTotalCents: 115779 },
      { name: 'VISACARD', qty: 1, unitCostCents: 115779, lineTotalCents: 115779 },
    ] as any, { invoiceTotalCents: 115779 });
    const discounts = out.reduce((a: number, l: any) => a + (l.discountCents ?? 0), 0);
    expect(discounts).toBe(3000);
    expect(out.some((l: any) => /visa/i.test(l.name))).toBe(false);
    expect(118779 - discounts).toBe(115779);
  });

  it('Sam: header total uses subtotal minus savings, not digit-misread candidates', () => {
    const h = extractInvoiceHeader([
      'SAM CLUB', 'SUBTOTAL 1,187.79', 'INST SV -10.00', 'INSTANT SAVINGS -20.00',
      'TOTAL 1,187.79', 'TOTAL 1,167.79', 'TOTAL 1,157.79', 'VISA 1,157.79',
    ].join('\n'));
    expect(h.subtotalCents).toBe(118779);
    expect(h.savingsCents).toBe(3000);
    expect(h.totalCents).toBe(115779);
    const merged = mergeInvoiceHeader(
      { supplier: 'Sam', subtotalCents: 118779, totalCents: 116779 } as any,
      h as any,
    );
    expect(merged.totalCents).toBe(115779);
  });
});
