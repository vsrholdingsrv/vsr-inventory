import { describe, expect, it } from 'vitest';
import { cleanInvoiceLines, extractInvoiceHeader, parseOcrText, supplementInvoiceLines } from '../src/invoice.js';
import { groupVisionWords } from '../src/vision.js';
describe('live4 variants', () => {
 it('United variant duplicates deduped by reconciliation', () => { const lines=[{name:'COCA COLA 12PK',qty:1,unitCostCents:899,lineTotalCents:899},{name:'LAYS CHIPS',qty:1,unitCostCents:399,lineTotalCents:399},{name:'COCA-COLA 12 PACK',qty:1,unitCostCents:899,lineTotalCents:899}]; expect(cleanInvoiceLines(lines as any,{invoiceTotalCents:1298}).length).toBe(2); });
 it('7-Eleven TID garbage does not drop items', () => { const r:any=parseOcrText(['7-ELEVEN','COCA COLA 20OZ 2.49','TID 12345678','LAYS CHIPS 1.99','MTN DEW 20OZ','TID: 87654321','2.49','SNICKERS BAR 1.79','SUBTOTAL 8.76','TAX 0.53','TOTAL 9.29'].join('\n')); expect(r.lines.length).toBeGreaterThanOrEqual(4); expect(r.totalCents).toBe(929); });
 it('Sam merged total and savings row', () => { const h:any=extractInvoiceHeader(['SAMS CLUB','SUBTOTAL 110.00','TAX 5.00','TOTAL 105.00 TOTAL SAVINGS 10.00'].join('\n')); expect(h.totalCents).toBe(10500); expect(h.savingsCents).toBe(1000); });
 it('Sam total not inflated when savings label variant', () => { const h:any=extractInvoiceHeader(['SAMS CLUB','SUBTOTAL 110.00','TAX 5.00','TOTAL 105.00','TOTAL SVGS 10.00'].join('\n')); expect(h.totalCents).toBe(10500); expect(h.savingsCents).toBe(1000); });
 it('supplement keeps same-price different items', () => { const base=[{name:'COKE',qty:1,unitCostCents:199,lineTotalCents:199}]; const extra=[{name:'PEPSI',qty:1,unitCostCents:199,lineTotalCents:199},{name:'SPRITE',qty:1,unitCostCents:199,lineTotalCents:199}]; expect(supplementInvoiceLines(base as any,extra as any,{invoiceTotalCents:597}).length).toBe(3); });
 it('vision overlapping duplicate words deduped', () => { const rows=groupVisionWords([{text:'COKE',left:10,yc:10,height:10,confidence:0.9},{text:'COKE',left:11,yc:11,height:10,confidence:0.5},{text:'2.49',left:100,yc:10,height:10}] as any,100); expect(rows).toEqual(['COKE 2.49']); });
});
