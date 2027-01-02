import { describe, expect, it } from 'vitest';
import { cleanInvoiceLines, extractInvoiceHeader, mergeInvoiceHeader, parseOcrText } from '../src/invoice.js';
describe('live5 variants', () => {
  it('United grand total beats category subtotal/total', () => {
    const h:any = extractInvoiceHeader(['UNITED DISTRIBUTORS','BEVERAGES SUBTOTAL 555.51','TOTAL 563.01','SUBTOTAL 3,586.64','TAX 7.50','GRAND TOTAL 3,594.14'].join('\n'));
    expect(h.totalCents).toBe(359414); expect(h.subtotalCents).toBe(358664);
  });
  it('United merge prefers grand-scale recon header', () => {
    const m:any = mergeInvoiceHeader({subtotalCents:55551,totalCents:56301,taxCents:750},{subtotalCents:358664,totalCents:359414,taxCents:750});
    expect(m.totalCents).toBe(359414);
  });
  it('fee/summary/garbled rows filtered, duplicates deduped, coffee kept', () => {
    const lines=[{name:'COCA COLA 12PK',qty:1,unitCostCents:899,lineTotalCents:899},{name:'COCA COLA 12PK',qty:1,unitCostCents:899,lineTotalCents:899},{name:'FUEL FEE',qty:1,unitCostCents:1500,lineTotalCents:1500},{name:'DELIVERY CHARGE',qty:1,unitCostCents:2500,lineTotalCents:2500},{name:'BEVERAGES SUBTOTAL',qty:1,unitCostCents:55551,lineTotalCents:55551},{name:'123 456 78',qty:1,unitCostCents:999,lineTotalCents:999},{name:'COFFEE 12OZ',qty:1,unitCostCents:499,lineTotalCents:499}];
    const out=cleanInvoiceLines(lines as any,{invoiceTotalCents:359414});
    expect(out.map((l:any)=>l.name)).toEqual(['COCA COLA 12PK','COFFEE 12OZ']);
  });
  it('Sam savings already in total is not subtracted again', () => {
    const h:any = extractInvoiceHeader(['SAMS CLUB','SUBTOTAL 1,200.00','TAX 49.00','TOTAL 1,249.00','TOTAL SAVINGS 100.00'].join('\n'));
    expect(h.subtotalCents).toBe(120000); expect(h.totalCents).toBe(124900); expect(h.savingsCents).toBe(10000);
  });
  it('Sam savings applied once as discount, no zero savings row', () => {
    const lines=[{name:'ITEM A',qty:1,unitCostCents:80000,lineTotalCents:80000},{name:'ITEM B',qty:1,unitCostCents:40000,lineTotalCents:40000},{name:'TOTAL SAVINGS',qty:1,unitCostCents:0,lineTotalCents:0,discountCents:10000}];
    const out=cleanInvoiceLines(lines as any,{invoiceTotalCents:124900,subtotalCents:120000,taxCents:4900,savingsCents:10000});
    expect(out.length).toBe(2);
    expect(out.reduce((a:number,l:any)=>a+(l.discountCents||0),0)).toBe(10000);
    expect(out.reduce((a:number,l:any)=>a+(l.qty*l.unitCostCents-(l.discountCents||0)),0)).toBe(120000);
  });
  it('7-Eleven numeric exception rows become items', () => {
    const r:any = parseOcrText(['7-ELEVEN EXCEPTION REPORT','UPC DESCRIPTION EXPECTED NET RECEIVED','049000050103 2 1.99 3.98','012000000927 3 1.49 4.47','040000001017 1 2.29 2.29','SUBTOTAL 10.74','TOTAL 10.74'].join('\n'));
    expect(r.lines.length).toBeGreaterThanOrEqual(3);
    expect(r.lines.every((l:any)=>/[A-Za-z]{3,}/.test(l.name))).toBe(true);
  });
});
