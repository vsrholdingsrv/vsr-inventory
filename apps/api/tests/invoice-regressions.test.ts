import { describe, expect, it } from 'vitest';
import { chooseBestLineSet, cleanInvoiceLines, parseVisionInvoice } from '../src/invoice';
describe('invoice regressions', () => {
  it('routes INST SV savings as a discount, never a negative unit cost', () => {
    const lines = cleanInvoiceLines([{ name: 'INST SV', qty: 1, unitCostCents: -440, totalCents: -440 }, { name: 'Milk', qty: 2, unitCostCents: 300 }]);
    expect(lines.every((l) => l.unitCostCents >= 0)).toBe(true);
    expect(lines.some((l:any)=>l.unitCostCents===0)).toBe(false); expect(lines.reduce((a:number,l:any)=>a+(l.discountCents||0),0)).toBe(440);
  });
  it('dedupes United-style repeats before scoring candidates', () => {
    const dup = Array.from({ length: 7 }, () => ({ name: 'Coke 12pk', qty: 2, unitCostCents: 500 }));
    const best = chooseBestLineSet([dup, [{ name: 'Coke 12pk', qty: 2, unitCostCents: 500 }, { name: 'Pepsi 12pk', qty: 1, unitCostCents: 450 }]]);
    expect(best).toHaveLength(2);
  });
  it('parses 7-Eleven delivered/returned rows as net quantity', () => {
    const text = ['7-Eleven', 'Invoice #: 123456', 'Coke 12pk delivered 8 returned 2', 'Pepsi 12pk delivered 5 returned 1', 'Water case delivered 4 returned 4'].join('\n');
    const parsed = parseVisionInvoice(text, text.split('\n'));
    expect(parsed.invoiceNumber).toBe('123456');
    expect(parsed.lines.find((l) => l.name.includes('Coke'))?.qty).toBe(6);
    expect(parsed.lines.find((l) => l.name.includes('Pepsi'))?.qty).toBe(4);
  });
});
import { finalizeLiveInvoice } from '../src/invoice';
describe('manual/local-review finalize path', () => {
  it('collapses 19 identical United lines and drops garbage at $3,586.64', () => {
    const line = { name: 'UNITED TEST ITEM 12CT', qty: 1, unitCostCents: 358664, discountCents: 0 };
    const lines = [...Array.from({ length: 19 }, () => ({ ...line })), { name: '7-ELEVEN THANK YOU', qty: 1, unitCostCents: 0, discountCents: 0 }, { name: 'TOTAL DUE', qty: 1, unitCostCents: 358664, discountCents: 0 }];
    const out: any = finalizeLiveInvoice({ supplier: 'United', totalCents: 358664, lines: cleanInvoiceLines(lines as any) } as any, null as any);
    expect(out.lines).toHaveLength(1);
    expect(out.totalCents).toBe(358664);
  });
});
