import { describe, it, expect } from 'vitest';
import { cleanInvoiceLines, extractInvoiceHeader, mergeInvoiceHeader, parseVisionInvoice } from '../src/invoice';
const L=(name:string,qty=1,unitCostCents=100,extra:any={})=>({name,qty,unitCostCents,lineTotalCents:qty*unitCostCents,discountCents:0,...extra});
describe('live retest 2',()=>{
 it('Sam comma total not truncated, savings are discounts, VISA/INST junk dropped',()=>{
  const raw='SAMS CLUB\nSUBTOTAL 939.13\nTAX 68.66\nTOTAL $1,007.79\nVISA 1007.79';
  const h=extractInvoiceHeader(raw); expect(h.totalCents).toBe(100779);
  const m=mergeInvoiceHeader({supplier:'SAMS CLUB',subtotalCents:93913,taxCents:6866,totalCents:779} as any,h);
  expect(m.totalCents).toBe(100779);
  const lines=cleanInvoiceLines([L('WATER 40PK',2,500),L('S INST SV',1,-300),L('INST SV',1,200),L('VISA ****1234',1,100779),L('INST',1,500)] as any);
  expect(lines.filter((l:any)=>l.discountCents>0).reduce((a:number,l:any)=>a+l.discountCents,0)).toBe(500);
  expect(lines.some((l:any)=>/visa|^inst$/i.test(l.name))).toBe(false);
  expect(lines.filter((l:any)=>l.lineTotalCents>0)).toHaveLength(1);
 });
 it('7-Eleven exception rows only, qty0 dropped, plain Cappucino kept',()=>{
  const raw=['7-ELEVEN','EXCEPTION REPORT','UPC DESCRIPTION EXPECTED RECEIVED DAMAGED NET','Cheese4z 10 0 0 0','Cappucino 12 12 0 12','GARBAGE ROW 99.99','ANOTHER GARBAGE 88.88'].join('\n');
  const p=parseVisionInvoice(raw, raw.split("\n"));
  expect(p.lines.map((l:any)=>l.name)).toEqual(expect.arrayContaining([expect.stringMatching(/Cappucino/i)]));
  expect(p.lines.some((l:any)=>/GARBAGE/i.test(l.name))).toBe(false);
  expect(cleanInvoiceLines([L('Cheese4z',0,0)] as any)).toHaveLength(1);
 });
 it('United header from raw, blank AI header filled, garbled dupes removed',()=>{
  const raw=['UNITED DISTRIBUTORS','INVOICE # U-123','OTHER','COCA COLA 12PK 2 10.00 20.00','BEVERAGES','PEPSI 12PK 3 9.00 27.00','SUBTOTAL 3586.64','FUEL SURCHARGE 7.50','GRAND TOTAL 3594.14'].join('\n');
  const h=extractInvoiceHeader(raw);
  expect(h).toMatchObject({subtotalCents:358664,surchargeCents:750,totalCents:359414});
  const m=mergeInvoiceHeader({supplier:'OTHER',invoiceNumber:'',subtotalCents:0,taxCents:0,surchargeCents:0,totalCents:0} as any,h);
  expect(m).toMatchObject({subtotalCents:358664,surchargeCents:750,totalCents:359414});
  expect(String(m.supplier)).toMatch(/UNITED/i);
  const lines=cleanInvoiceLines([L('COCA COLA 12PK',2,1000),L('COCA-COLA 12PK',2,1000),L('PEPSI 12PK',3,900),L('PEPSI 12PK',3,900)] as any);
  expect(lines).toHaveLength(2);
  const v=parseVisionInvoice(raw,raw.split('\n'));
  expect(v.totalCents).toBe(359414);
 });
});
