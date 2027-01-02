import { describe, expect, it } from 'vitest';
import { cleanInvoiceLines, extractInvoiceHeader, parseOcrText } from '../src/invoice';
describe('live6', () => {
it('United category total is not grand', () => {
const h=extractInvoiceHeader(['UNITED','CATEGORY TOTAL 563.00','CATEGORY TOTAL 563.00','SUBTOTAL 1200.00','GRAND TOTAL 1234.56'].join(String.fromCharCode(10)));
expect(h.totalCents).toBe(123456);
});
it('7-Eleven header qty2026 dropped', () => {
const out=cleanInvoiceLines([{name:'7-ELEVEN TOTAL DELIVERED COUNT 2026',qty:2026,unitCostCents:100,totalCents:100},{name:'COKE 20OZ',qty:12,unitCostCents:100,totalCents:1200}]);
expect(out).toHaveLength(1);
});
it('Sam discounts from header math', () => {
const out=cleanInvoiceLines([{name:'WATER PACK 40',qty:1,unitCostCents:6000,totalCents:6000},{name:'SODA PACK 12',qty:1,unitCostCents:4000,totalCents:4000}],{invoiceTotalCents:10000,subtotalCents:11000,taxCents:0,savingsCents:0});
expect(out[0].discountCents).toBe(1000);
expect(out[0].unitCostCents).toBe(7000);
});
});
