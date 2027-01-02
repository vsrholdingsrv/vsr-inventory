import {describe,it,expect} from 'vitest';
import {extractInvoiceHeader,normalizeCandidateTotals} from '../src/invoice';
describe('live9 truncated candidate',()=>{
 it('restores 1157.79 from amountCents 779 label',()=>{
  expect(normalizeCandidateTotals([{label:'TOTAL 1157.79',amountCents:779,kind:'grand'}])[0].amountCents).toBe(115779);
  expect(normalizeCandidateTotals([{label:'TOTAL 1,157.79',amountCents:779,kind:'grand'}])[0].amountCents).toBe(115779);
 });
 it('parses Sam subtotal savings total',()=>{
  const h=extractInvoiceHeader(['SAM CLUB','SUBTOTAL 1267.71','INSTANT SAVINGS 109.92','TOTAL 1157.79'].join('\n'));
  expect(h.subtotalCents).toBe(126771); expect(h.totalCents).toBe(115779);
  expect(h.candidateTotals.some(c=>c.amountCents===115779)).toBe(true);
 });
});
