import { describe, expect, it } from 'vitest';
import { cleanInvoiceLines, dedupeVisionLines, extractInvoiceHeader, parseVisionInvoice } from '../src/invoice';
describe('live8 vision pull', () => {
  it('United grand candidate that is subtotal gets fuel surcharge added', () => {
    const h:any = extractInvoiceHeader(['UNITED CUSTOM DISTRIBUTION','SUBTOTAL 3,586.64','FUEL SURCHARGE 7.50','GRAND TOTAL 3,586.64'].join('\n'));
    expect(h.surchargeCents).toBe(750); expect(h.totalCents).toBe(359414);
    expect(h.candidateTotals.find((c:any)=>c.kind==='grand')?.amountCents).toBe(359414);
  });
  it('Sam savings candidate total 10c over net snaps to net', () => {
    const h:any = extractInvoiceHeader(['SAM CLUB','SUBTOTAL 110.00','INSTANT SAVINGS 8.80','TOTAL 101.30'].join('\n'));
    expect(h.savingsCents).toBe(880); expect(h.totalCents).toBe(10120);
    expect(h.candidateTotals.some((c:any)=>c.amountCents===10130)).toBe(false);
  });
  it('dedupes raw-prefixed duplicates', () => {
    const out:any[] = dedupeVisionLines([{name:'COCA COLA 20OZ',qty:2,unitCostCents:249},{name:'raw-COCA COLA 20OZ',qty:2,unitCostCents:249},{name:'12345 PEPSI COLA 20OZ',qty:1,unitCostCents:249},{name:'PEPSI COLA 20OZ',qty:1,unitCostCents:249}] as any);
    expect(out.length).toBe(2);
  });
  it('drops 7-Eleven garbage and keeps exception items', () => {
    const rows=['7-ELEVEN STORE 12345','EXCEPTION REPORT','012345678905 ZYN COOL MINT 6MG 5 4.00 20.00','098765432109 VELO PLUS MINT 2 5.00 10.00','Grand Total 30.00'];
    const r:any = parseVisionInvoice(rows.join('\n'), rows);
    const names=r.lines.map((l:any)=>String(l.name).toUpperCase()).join('|');
    expect(names).not.toContain('ELEVEN'); expect(names).toContain('ZYN'); expect(names).toContain('VELO');
    const cleaned:any[] = cleanInvoiceLines([{name:'7-ELEVEN STORE #123',qty:1,unitCostCents:1000,barcode:'012345678905'},{name:'Exception ZYN COOL MINT',qty:0,unitCostCents:400}] as any);
    expect(cleaned.map((l:any)=>l.name).join('|')).not.toMatch(/eleven/i);
    expect(cleaned.some((l:any)=>/ZYN/.test(l.name))).toBe(true);
  });
});
