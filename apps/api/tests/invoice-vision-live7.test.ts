import { describe, it, expect } from 'vitest';
import { extractInvoiceHeader, cleanInvoiceLines, dedupeVisionLines } from '../src/invoice';
describe('vision live7',()=>{
  it('grand total on next line wins over repeated category total, candidates exposed',()=>{
    const raw=['UNITED','CATEGORY TOTAL $563.01','CATEGORY TOTAL $563.01','SUBTOTAL $1,100.00','GRAND TOTAL','$1,157.79'].join('\n');
    const h:any=extractInvoiceHeader(raw);
    expect(h.totalCents).toBe(115779);
    expect(h.candidateTotals.some((c:any)=>c.kind==='grand'&&c.amountCents===115779)).toBe(true);
  });
  it('qty 2026 garbage filtered and duplicates deduped preserving discount',()=>{
    const lines:any=dedupeVisionLines([
      {name:'GARBAGE DATE ROW',qty:2026,unitCostCents:100,totalCents:202600},
      {name:'COCA COLA 12PK',qty:2,unitCostCents:500,totalCents:1000,discountCents:0},
      {name:'COCA COLA 12PK',qty:2,unitCostCents:500,totalCents:1000,discountCents:300},
    ] as any);
    expect(lines.some((l:any)=>l.qty===2026)).toBe(false);
    expect(lines.filter((l:any)=>/COCA/.test(l.name))).toHaveLength(1);
    expect(lines[0].discountCents).toBeGreaterThan(0);
  });
  it('dedupeVisionLines drops year qty',()=>{
    expect(dedupeVisionLines([{name:'X ITEM',qty:2026,unitCostCents:100}] as any)).toHaveLength(0);
  });
});
