import { describe, it, expect } from 'vitest';
import { parseOcrText, ocrQualityScore, shouldRetryRotatedOcr } from '../src/invoice';

describe('United Custom Distribution table invoice', () => {
  const text = [
    'UNITED CUSTOM DISTRIBUTION LLC',
    'Invoice #: 884120  Date: 12/29/2026',
    'Description Qty Cost SRP Total',
    'COCA COLA 20OZ 10 18.50 1.99 185.00',
    'RB1718 2 48 RED BULL 8.4OZ 24PK $45.99 $2.40 $91.98',
    '611269991000',
    'DORITOS NACHO 2.75OZ 5 12.25 1.49 61.25',
    'Subtotal 3,586.64',
    'Fuel Surcharge 7.50',
    'Grand Total 3,594.14',
  ].join('\n');
  it('extracts supplier, number, date, totals and all lines', () => {
    const r = parseOcrText(text);
    expect(r.supplier).toBe('United Custom Distribution');
    expect(r.invoiceNumber).toBe('884120');
    expect(r.invoiceDate).toBe('2026-12-29');
    expect(r.subtotalCents).toBe(358664);
    expect(r.surchargeCents).toBe(750);
    expect(r.totalCents).toBe(359414);
    expect(r.lines).toHaveLength(3);
    expect(r.lines[0].unitCostCents).toBeGreaterThan(0);
    expect(r.lines.some((l) => l.barcode === '611269991000')).toBe(true);
  });
});

describe('7-ELEVEN Final Exception sheet', () => {
  const text = [
    '7-ELEVEN',
    'Final Exception Report 12/29/26',
    'UPC Description Expected Net Received',
    '049000050103 COCA COLA 20OZ 24 20',
    '028400090516 DORITOS NACHO 12 12',
    '040000001017 SNICKERS BAR 36 30 -6',
  ].join('\n');
  it('uses Net Received as qty with zero cost', () => {
    const r = parseOcrText(text);
    expect(r.supplier).toBe('7-ELEVEN');
    expect(r.invoiceDate).toBe('2026-12-29');
    expect(r.lines).toHaveLength(3);
    expect(r.lines[0]).toMatchObject({ barcode: '049000050103', qty: 20, unitCostCents: 0 });
    expect(r.lines[2]).toMatchObject({ qty: 30 });
  });
});

describe("Sam's Club receipt", () => {
  const text = [
    "SAM'S CLUB",
    '12/29/26',
    '123456 BLUE85BOXME 108.08',
    '234567 MARLGOLD72B 110.42',
    '345678 BASIC BX 10 78.92',
    '123456 BLUE85BOXME 108.08',
    '# ITEMS SOLD 18',
    'SUBTOTAL 1,080.00',
    'TAX 77.79',
    'TOTAL 1,187.79',
    'TOTAL 1,167.79',
    'TOTAL 1,157.79',
  ].join('\n');
  it('parses receipt rows, dedupes, reconciles total', () => {
    const r = parseOcrText(text);
    expect(r.supplier).toBe("Sam's Club");
    expect(r.invoiceDate).toBe('2026-12-29');
    expect(r.lines).toHaveLength(3);
    expect(r.lines[0].unitCostCents).toBe(10808);
    expect(r.lines[2]).toMatchObject({ qty: 1, unitCostCents: 7892 });
    expect(r.subtotalCents).toBe(108000);
    expect(r.taxCents).toBe(7779);
    expect(r.totalCents).toBe(115779);
  });
});

describe('sideways OCR quality', () => {
  it('flags gibberish for rotated retry', () => {
    const gibberish = 'xkcd zqplm wvtr bnmk jhgf dsap oiuy trew qazx swdc vfrt';
    expect(ocrQualityScore(gibberish)).toBeLessThan(0.35);
    expect(shouldRetryRotatedOcr(gibberish, 0)).toBe(true);
    expect(shouldRetryRotatedOcr('COCA COLA TOTAL 12.99 INVOICE DATE RECEIVED EXPECTED', 3)).toBe(false);
  });
});
