import { describe, it, expect } from 'vitest';
import {
  cleanInvoiceLines, extractInvoiceDate, parseOcrText,
  plausibleInvoiceNumber,
} from '../src/invoice';

describe('Dec 29 live retest: United duplicates and totals', () => {
  it('dedupes structured vs raw rows and drops total/cases lines', () => {
    const lines = cleanInvoiceLines([
      { name: 'COCA COLA 20OZ', qty: 10, unitCostCents: 1850, totalCents: 18500 },
      { name: '884120 COCA COLA 20OZ 24PK', qty: 1, unitCostCents: 18500, totalCents: 18500 },
      { name: 'RED BULL 8.4OZ', qty: 2, unitCostCents: 4599, totalCents: 9198 },
      { name: 'RB1718 RED BULL 8.4OZ 24PK', qty: 2, unitCostCents: 4599, totalCents: 9198 },
      { name: 'Other Subtotal', qty: 1, unitCostCents: 55591, totalCents: 55591 },
      { name: 'Grand Total', qty: 1, unitCostCents: 359414, totalCents: 359414 },
      { name: 'Total Cases', qty: 33, unitCostCents: 0, totalCents: 0 },
      { name: 'Pallets Delivered Total', qty: 2, unitCostCents: 0, totalCents: 0 },
    ], { invoiceTotalCents: 359414 });
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.name)).toEqual(['COCA COLA 20OZ', 'RED BULL 8.4OZ']);
  });
  it('keeps totals in header only for United OCR text', () => {
    const r = parseOcrText([
      'UNITED CUSTOM DISTRIBUTION LLC', 'Invoice #: 884120 Date: 12/29/2026',
      'Description Qty Cost SRP Total', 'COCA COLA 20OZ 10 18.50 1.99 185.00', 'Other Subtotal 555.91',
      'Total Cases 33', 'Grand Total 740.91',
    ].join('\n'));
    expect(r.lines.some((l) => /subtotal|grand total|cases/i.test(l.name))).toBe(false);
    expect(r.totalCents).toBe(74091);
  });
});

describe('Dec 29 live retest: 7-Eleven sideways exception', () => {
  const text = [
    '7-ELEVEN Exception Report', 'Invoice PSA', 'Date 12/29/2026',
    'ELEVEN Exception 4',
    '12 0 BIGA STACK CHEESEDZ 049O00012345 net0',
    'F10 CAPPUCINO 0284OO123456 net2',
  ].join('\n');
  it('extracts items, date, and rejects garbage invoice number', () => {
    const r = parseOcrText(text);
    expect(r.invoiceDate).toBe('2026-12-29');
    expect(r.invoiceNumber ?? '').toBe('');
    expect(r.lines.some((l) => /ELEVEN Exception/i.test(l.name))).toBe(false);
    const biga = r.lines.find((l) => /BIGA/i.test(l.name));
    expect(biga?.qty).toBe(0);
    expect(biga?.barcode).toBe('049000012345');
    const cap = r.lines.find((l) => /CAPPUCINO/i.test(l.name));
    expect(cap?.qty).toBe(2);
  });
});

describe('Dec 29 live retest: Sams savings and totals', () => {
  const text = [
    "SAM'S CLUB", 'Invoice ahead', '12/29/26',
    '345678 BASIC BX 10 78.92 78.92',
    '123456 PAPER TOWELS 2 19.98 39.96',
    'S INST SV 3.00', 'Instant Savings 8.80',
    'emit x 1,157.79', 'TOTAL 1,157.79',
  ].join('\n');
  it('negates per-item savings, drops summary/total lines, fixes BASIC BX', () => {
    const r = parseOcrText(text);
    expect(r.invoiceDate).toBe('2026-12-29');
    expect(r.invoiceNumber ?? '').toBe('');
    expect(r.totalCents).toBe(115779);
    const basic = r.lines.find((l) => /BASIC BX/i.test(l.name));
    expect(basic?.qty).toBe(1);
    expect(basic?.unitCostCents).toBe(7892);
    const sv = r.lines.find((l) => /INST SV/i.test(l.name));
    expect(sv?.unitCostCents).toBe(0); expect(sv?.discountCents).toBeGreaterThan(0);
    expect(r.lines.some((l) => /^instant savings$/i.test(l.name.trim()))).toBe(false);
    expect(r.lines.some((l) => /emit/i.test(l.name))).toBe(false);
  });
  it('cleaner drops garbled total-as-line at invoice total', () => {
    const lines = cleanInvoiceLines([
      { name: 'emit x', qty: 1, unitCostCents: 115779, totalCents: 115779 },
      { name: 'S INST SV', qty: 1, unitCostCents: 300, totalCents: 300 },
    ], { invoiceTotalCents: 115779 });
    expect(lines).toHaveLength(1);
    expect(lines[0].unitCostCents).toBe(0); expect(lines[0].discountCents).toBe(300);
  });
});

describe('header plausibility', () => {
  it('rejects PSA/ahead, accepts real numbers, parses 2-digit year', () => {
    expect(plausibleInvoiceNumber('PSA')).toBe('');
    expect(plausibleInvoiceNumber('ahead')).toBe('');
    expect(plausibleInvoiceNumber('884120')).toBe('884120');
    expect(extractInvoiceDate('12/29/26')).toBe('2026-12-29');
    expect(extractInvoiceDate('12 / 29 / 2026')).toBe('2026-12-29');
  });
});

import { supplementInvoiceLines, pricedLineCount, confirmLines } from '../src/invoice';
import { testDatabase } from './database';

describe('third retest iteration', () => {
  it('7-Eleven net-0 qty0 line survives clean with warning, draft not aborted', () => {
    const out = cleanInvoiceLines([
      { name: 'COCA COLA 20OZ', qty: 12, unitCostCents: 150, totalCents: 1800 },
      { name: 'PEPSI 20OZ NET 0', qty: 0, unitCostCents: 150, totalCents: 0 },
    ] as any);
    expect(out).toHaveLength(2);
    const net0: any = out.find((l: any) => l.qty === 0);
    expect(net0).toBeTruthy();
    expect(net0.note).toMatch(/Net 0/);
  });

  it('DB constraint path: invoice_lines accepts qty 0, schema idempotent', async () => {
    const { db } = await testDatabase();
    const store: any = await db.query("INSERT INTO stores (code, name) VALUES ('STORE-QTY0','Store Qty0') RETURNING id");
    const scan: any = await db.query("INSERT INTO invoice_scans (store_id, status) VALUES ($1,'draft') RETURNING id", [store.rows[0].id]);
    await db.query("INSERT INTO invoice_lines (invoice_scan_id, name, qty, unit_cost_cents) VALUES ($1,'PEPSI NET 0',0,150), ($1,'COKE',12,150)", [scan.rows[0].id]);
    const r: any = await db.query("SELECT qty FROM invoice_lines WHERE name='PEPSI NET 0'");
    expect(Number(r.rows[0].qty)).toBe(0);
  });

  it('confirmLines creates no movement for qty0', () => {
    const res: any = confirmLines({ id: 'd1', status: 'draft', lines: [{ id: 'l1', productId: 'p1', qty: 0, unitCostCents: 150, status: 'matched', name: 'PEPSI NET 0' }] } as any, ['l1']);
    expect(res.movements).toHaveLength(0);
  });

  it("Sam's: garbage $0 header lines dropped, 18 OCR receipt items survive supplement", () => {
    const garbage = [
      { name: '18', qty: 1, unitCostCents: 0, totalCents: 0 },
      { name: 'TOB', qty: 1, unitCostCents: 0, totalCents: 0 },
      { name: "sam's club", qty: 1, unitCostCents: 0, totalCents: 0 },
    ];
    expect(pricedLineCount(cleanInvoiceLines(garbage as any))).toBe(0);
    const items = Array.from({ length: 18 }, (_, i) => ({
      name: 'RECEIPT ITEM ' + (i + 1) + ' PACK', qty: 1,
      unitCostCents: 500 + i * 137, totalCents: 500 + i * 137,
    }));
    const out = supplementInvoiceLines(garbage as any, items as any);
    expect(out).toHaveLength(18);
    expect(out.some((l: any) => ['18', 'TOB', "sam's club"].includes(l.name))).toBe(false);
  });

  it('Sam header date parsed from receipt text', () => {
    const parsed = parseOcrText(["SAM'S CLUB",'12/15/26','345678 BASIC BX 10 78.92 78.92'].join(String.fromCharCode(10)));
    expect(parsed.invoiceDate).toBe('2026-12-15');
  });

  it('United garbled duplicates same cost collapse, distinct same-brand diff cost/qty survive', () => {
    const pairs: any[] = [
      { name: 'Jergens Ultra Healing Lotion', qty: 6, unitCostCents: 899, totalCents: 5394 },
      { name: 'JERGENS ULTRA HEALNG LOTON', qty: 6, unitCostCents: 899, totalCents: 5394 },
      { name: 'Secret Clinical Strength Antiperspirant', qty: 12, unitCostCents: 649, totalCents: 7788 },
      { name: 'SECRET CLINCL STRNGTH', qty: 12, unitCostCents: 649, totalCents: 7788 },
      { name: 'STP Oil Treatment', qty: 24, unitCostCents: 399, totalCents: 9576 },
      { name: 'STP OIL TREATMNT', qty: 24, unitCostCents: 399, totalCents: 9576 },
      { name: 'Valvoline Motor Oil 5W30', qty: 12, unitCostCents: 1299, totalCents: 15588 },
      { name: 'VALVOLINE 5W30 OIL', qty: 12, unitCostCents: 1299, totalCents: 15588 },
      { name: 'Vicks VapoRub Ointment', qty: 12, unitCostCents: 749, totalCents: 8988 },
      { name: 'VICKS VAPORUB', qty: 12, unitCostCents: 749, totalCents: 8988 },
      { name: 'VIP Air Freshener', qty: 36, unitCostCents: 199, totalCents: 7164 },
      { name: 'VIP AIR FRESHNR', qty: 36, unitCostCents: 199, totalCents: 7164 },
      { name: 'Valvoline Transmission Fluid', qty: 12, unitCostCents: 1599, totalCents: 19188 },
    ];
    const out = cleanInvoiceLines(pairs);
    expect(out).toHaveLength(7);
  });
});
