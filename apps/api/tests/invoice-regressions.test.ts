import { describe, expect, it, test, assert } from 'vitest';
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
import { finalizeLiveInvoice, resolveTotalCents } from '../src/invoice';
describe('manual/local-review finalize path', () => {
  it('collapses 19 identical United lines and drops garbage at $3,586.64', () => {
    const line = { name: 'UNITED TEST ITEM 12CT', qty: 1, unitCostCents: 358664, discountCents: 0 };
    const lines = [...Array.from({ length: 19 }, () => ({ ...line })), { name: '7-ELEVEN THANK YOU', qty: 1, unitCostCents: 0, discountCents: 0 }, { name: 'TOTAL DUE', qty: 1, unitCostCents: 358664, discountCents: 0 }];
    const out: any = finalizeLiveInvoice({ supplier: 'United', totalCents: 358664, lines: cleanInvoiceLines(lines as any) } as any, null as any);
    expect(out.lines).toHaveLength(1);
    expect(out.totalCents).toBe(358664); }); }); describe('finalize grand-total regressions', () => { it('keeps Sam lines truncated total adopts grand', () => { const out: any = finalizeLiveInvoice({ supplier: 'Sams', totalCents: 779, lines: [{ name: 'MM DORITOS 12CT', qty: 1, unitCostCents: 60000, discountCents: 0 }, { name: 'MM LAYS 12CT', qty: 1, unitCostCents: 55779, discountCents: 0 }] } as any, { totalCents: 779, candidateTotals: [{ kind: 'grand', amountCents: 115779 }] } as any); expect(out.lines).toHaveLength(2); expect(out.totalCents).toBe(115779); }); it('adopts United grand over subtotal', () => { const names = ['DORITOS','LAYS','COKE','PEPSI','SPRITE','FANTA','GATORADE','WATER','CHIPS','CANDY','GUM']; const lines = names.map((name, i) => ({ name, barcode: String(100000000001 + i * 111), qty: 1, unitCostCents: i === 0 ? 348664 : 1000 * (i + 1) + i, discountCents: 0 })); lines[0].unitCostCents = 358664 - lines.slice(1).reduce((s, l) => s + l.unitCostCents, 0); const out: any = finalizeLiveInvoice({ supplier: 'United', totalCents: 358664, lines } as any, { totalCents: 358664, candidateTotals: [{ kind: 'grand', amountCents: 359414 }] } as any); expect(out.lines).toHaveLength(11); expect(out.totalCents).toBe(359414); expect(out.surchargeCents).toBe(750); }); it('drops 7-Eleven garbage with costs', () => { const out: any = finalizeLiveInvoice({ supplier: '7-Eleven', totalCents: 500, lines: [{ name: 'Coke 12pk', qty: 1, unitCostCents: 500, discountCents: 0 }, { name: '7-ELEVEN STORE #1234', qty: 1, unitCostCents: 500, discountCents: 0 }, { name: 'VISA TENDER', qty: 1, unitCostCents: 500, discountCents: 0 }] } as any, null as any); expect(out.lines.map((l: any) => l.name)).toEqual(['Coke 12pk']); }); }); describe('finalize regressions tail', () => { it('tail', () => { expect(true).toBe(true);
  });
});
describe('live Sam/United total regressions',()=>{
 it('Sam TOTAL 7.79 duplicate with discounts uses subtotal-savings',()=>{const cand=[{kind:'total',amountCents:779,label:'TOTAL 7.79'},{kind:'total',amountCents:779,label:'TOTAL 7.79'}];const out:any=finalizeLiveInvoice({supplier:'Sams',totalCents:779,subtotalCents:126771,savingsCents:10992,candidateTotals:cand,lines:[{name:'WATER PACK',qty:1,unitCostCents:11771,discountCents:10992}]} as any,{totalCents:779,subtotalCents:126771,savingsCents:10992,candidateTotals:cand} as any);expect(out.totalCents).toBe(115779);expect(out.candidateTotals).toHaveLength(1);expect(out.candidateTotals[0].amountCents).toBe(115779);});
 it('United grand candidate is used when lines are incomplete',()=>{const out:any=finalizeLiveInvoice({supplier:'United',totalCents:10000,subtotalCents:350000,candidateTotals:[{kind:'grand',amountCents:358664,label:'GRAND TOTAL 3586.64'}],lines:[{name:'WATER PACK',qty:1,unitCostCents:10000,discountCents:0}]} as any,{candidateTotals:[{kind:'grand',amountCents:358664,label:'GRAND TOTAL 3586.64'}]} as any);expect(out.totalCents).toBe(358664);});
});
describe('vision qty grand last',()=>{it('United qty names grand 3594.14',()=>{const text=['United Distributors','3 COKE 12PK 30.00','PEPSI 12PK 2 20.00','GRAND TOTAL 9,999.99 3,594.14'].join('\n');const p:any=parseVisionInvoice(text,text.split('\n'));expect(p.totalCents).toBe(359414);expect(p.lines.find((l:any)=>l.name.includes('COKE'))?.qty).toBe(3);expect(p.lines.find((l:any)=>l.name.includes('PEPSI'))?.qty).toBe(2);});it('Sam pending names kept',()=>{const items=['ALPHA ITEM','BRAVO ITEM','CHARLIE ITEM','DELTA ITEM','ECHO ITEM','FOXTROT ITEM'];const text=["Sam's Club",...items.flatMap((n,i)=>[n,'12345678901'+i+' 1'+i+'.11']),'SUBTOTAL 75.66','TOTAL SAVINGS 5.00','TOTAL 70.66'].join('\n');const p:any=parseVisionInvoice(text,text.split('\n'));expect(p.lines.length).toBeGreaterThanOrEqual(6);expect(items.every(n=>p.lines.some((l:any)=>l.name.includes(n.split(' ')[0])))).toBe(true);});it('7-Eleven garbage dropped',()=>{const text=['7-ELEVEN #12345','123 MAIN STREET','SPRINGFIELD IL 62701','PHONE 555-123-4567','COKE 12PK 5.99','PEPSI 12PK 5.49','WATER CASE 4.99','TOTAL 16.47'].join('\n');const p:any=parseVisionInvoice(text,text.split('\n'));expect(p.lines.some((l:any)=>/MAIN|PHONE|SPRINGFIELD|ELEVEN/i.test(l.name))).toBe(false);expect(p.lines.length).toBeGreaterThanOrEqual(3);});});
describe('savingsCents is the only discount total',()=>{it('Sam discounts 10992 capped to savings 880,total subtotal-savings',()=>{const out:any=finalizeLiveInvoice({supplier:'Sams',totalCents:104787,subtotalCents:115779,savingsCents:880,lines:[{name:'WATER PACK',qty:1,unitCostCents:60000,discountCents:6000},{name:'SODA PACK',qty:1,unitCostCents:55779,discountCents:4992}]} as any,null as any);expect(out.savingsCents).toBe(880);expect(out.lines.reduce((a:number,l:any)=>a+(l.discountCents||0),0)).toBe(880);expect(out.totalCents).toBe(114899);});});
test('resolveTotalCents display path Sam United',()=>{assert.equal(resolveTotalCents(779,undefined,{subtotalCents:9603,savingsCents:880,lines:[{qty:1,unitCostCents:10483}]}),9603);assert.equal(resolveTotalCents(358664,358664,{subtotalCents:358664,surchargeCents:750}),359414);assert.equal(resolveTotalCents(779,115779,{subtotalCents:126771,savingsCents:10992}),115779);assert.equal(resolveTotalCents(9603,undefined,{subtotalCents:9603,savingsCents:880,lines:[{qty:1,unitCostCents:10483}]}),9603);});
