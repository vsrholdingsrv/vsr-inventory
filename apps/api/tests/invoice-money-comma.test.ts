import { describe, expect, it } from 'vitest';
import { extractInvoiceHeader, normalizeCandidateTotals, repairLiveCandidate } from '../src/invoice';
describe('comma money parsers', () => {
 it('Sam TOTAL 1,157.79 is 115779, never 779', () => {
  expect(normalizeCandidateTotals([{kind:'total',label:'TOTAL 1,157.79',amountCents:779}] as any)[0].amountCents).toBe(115779);
  expect(normalizeCandidateTotals([{kind:'total',label:'TOTAL',amount:'1,157.79',amountCents:779}] as any)[0].amountCents).toBe(115779);
  const h:any=extractInvoiceHeader('SUBTOTAL 1,100.00\nTOTAL 1,157.79');
  expect(h.totalCents).toBe(115779);
  expect(h.candidateTotals.some((c:any)=>c.amountCents===779)).toBe(false);
 });
 it('United fuel surcharge is kept as candidate and header', () => {
  const h:any=extractInvoiceHeader('SUBTOTAL 563.01\nFUEL SURCHARGE 7.50\nGRAND TOTAL 570.51');
  expect(h.surchargeCents).toBe(750);
  expect(h.candidateTotals.some((c:any)=>c.kind==='surcharge'&&c.amountCents===750)).toBe(true);
  const r:any=repairLiveCandidate({totalCents:57051,candidateTotals:[]},{totalCents:57051,candidateTotals:[{kind:'surcharge',label:'FUEL SURCHARGE 7.50',amountCents:750}]},[]);
  expect(r.surchargeCents).toBe(750);
 });
 it('truncated raw total does not override full candidate', () => {
  const r:any=repairLiveCandidate({totalCents:779,candidateTotals:[{kind:'total',label:'TOTAL 1,157.79',amountCents:779}]},{totalCents:779,grandTotalCents:779,candidateTotals:[{kind:'total',label:'TOTAL 1,157.79',amountCents:779}]},['TOTAL 1,157.79']);
  expect(r.totalCents).toBe(115779);
  expect(r.candidateTotals.some((c:any)=>c.amountCents===779)).toBe(false);
 });
});
