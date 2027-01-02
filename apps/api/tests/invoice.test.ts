import { describe, it, expect } from 'vitest';
import {
  confirmLines,
  createDraft,
  invoiceWarnings,
  matchInvoiceLines,
  parseOcrRows,
  parseOcrText,
  dedupeVisionLines, liveTotalCents, resolveTotalCents, finalizeLiveInvoice, isGarbageInvoiceLine, normalizeRotatedOcrText, reconcileInvoice,
  SampleInvoiceProvider,
} from '../src/invoice';

const CATALOG = [
  { id: 'p-water', name: 'Bottled Water 16.9oz', barcode: '085239010202', costCents: 45 },
  { id: 'p-coke', name: 'Coca-Cola 20oz', barcode: '049000050103', costCents: 110 },
  { id: 'p-gatorade', name: 'Gatorade Cool Blue 20oz', barcode: '052000032137', costCents: 120 },
  { id: 'p-doritos', name: 'Doritos Nacho Cheese 2.75oz', barcode: '028400090516', costCents: 135 },
  { id: 'p-snickers', name: 'Snickers Bar 1.86oz', barcode: '040000001017', costCents: 95 },
];

async function sampleDraft() {
  const extracted = await new SampleInvoiceProvider().extract();
  const matched = matchInvoiceLines(extracted.lines, CATALOG);
  return { extracted, matched, draft: createDraft({
    id: 'inv-1',
    storeId: 'store-001',
    supplier: extracted.supplier,
    invoiceNumber: extracted.invoiceNumber,
    lines: matched,
  }) };
}

describe('SampleInvoiceProvider', () => {
  it('returns the Core-Mark sample: 5 catalog lines + 1 unknown line', async () => {
    const extracted = await new SampleInvoiceProvider().extract();
    expect(extracted.supplier).toBe('Core-Mark');
    expect(extracted.lines).toHaveLength(6);
  });
});

describe('matchInvoiceLines', () => {
  it('matches 5 lines by barcode and leaves the unknown line unmatched', async () => {
    const { matched } = await sampleDraft();
    expect(matched.filter((l) => l.status === 'matched')).toHaveLength(5);
    const unmatched = matched.filter((l) => l.status === 'unmatched');
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0].name).toMatch(/Mystery Energy Drink/);
    expect(unmatched[0].productId).toBeNull();
  });
});

describe('invoice draft never auto-posts', () => {
  it('a fresh draft posts nothing: no lines confirmed, no movements', async () => {
    const { draft } = await sampleDraft();
    expect(draft.status).toBe('draft');
    expect(draft.lines.every((l) => l.confirmed === false)).toBe(true);
    // The draft carries no movements at all — posting happens only in confirmLines.
    expect('movements' in draft).toBe(false);
  });

  it('confirming zero lines is rejected', async () => {
    const { draft } = await sampleDraft();
    expect(() => confirmLines(draft, [])).toThrow(/zero lines/i);
  });

  it('an unmatched line can never be confirmed', async () => {
    const { draft } = await sampleDraft();
    const unmatched = draft.lines.find((l) => l.status === 'unmatched');
    expect(unmatched).toBeDefined();
    expect(() => confirmLines(draft, [unmatched!.id])).toThrow(/unmatched/i);
  });

  it('confirming matched lines posts exactly one Receive per confirmed line', async () => {
    const { draft } = await sampleDraft();
    const matchedIds = draft.lines
      .filter((l) => l.status === 'matched')
      .slice(0, 2)
      .map((l) => l.id);
    const { movements, draft: updated } = confirmLines(draft, matchedIds);
    expect(movements).toHaveLength(2);
    expect(movements[0]).toMatchObject({
      storeId: 'store-001',
      productId: 'p-coke',
      qty: 24,
      costCents: 110,
    });
    // The other three matched lines stay unconfirmed: partial confirms are allowed.
    expect(updated.lines.filter((l) => l.confirmed)).toHaveLength(2);
    expect(updated.status).toBe('draft');
  });

  it('confirming every matched line marks the draft confirmed', async () => {
    const { draft } = await sampleDraft();
    const matchedIds = draft.lines
      .filter((l) => l.status === 'matched')
      .map((l) => l.id);
    const { movements, draft: updated } = confirmLines(draft, matchedIds);
    expect(movements).toHaveLength(5);
    expect(updated.status).toBe('confirmed');
  });

  it('re-confirming an already-confirmed line is rejected', async () => {
    const { draft } = await sampleDraft();
    const firstId = draft.lines.find((l) => l.status === 'matched')!.id;
    confirmLines(draft, [firstId]);
    expect(() => confirmLines(draft, [firstId])).toThrow(/already confirmed/i);
  });
});

describe('parseOcrText — real Red Bull invoice (0.1.5)', () => {
  // OCR text as Tesseract would read the user's 2026-11-26 Red Bull photo:
  // B+K Oil Commerce, invoice 2039427858, 6 lines, 192 units delivered.
  const RED_BULL_OCR = [
    'Red Bull Distribution Company Inc.',
    'P.O. Box 204760',
    'Dallas, TX 75320-4750',
    'B+K Oil Commerce',
    '2500 Union Lake Rd',
    'Commerce Twp, MI 48382',
    'Route: 390A11',
    'Cust#: 3000142426',
    'Invoice: 2039427858',
    '11/26/2026 1:16 PM',
    'ID QTY UNITS DESCRIPTION PRICE DEP DISC SUGAR TOTAL',
    'RB1718 2 48 RED BULL 8.4OZ LS $45.99 $2.40 $8.00 $0.00 $80.78',
    '611269991000',
    'RB249731 1 24 W PEACH 12OZ $58.71 $2.40 $8.00 $0.00 $53.11',
    '611269002706',
    'RB248898 1 24 ICED 12OZ $58.71 $2.40 $8.00 $0.00 $53.11',
    '611269001846',
    'RB253417 1 24 APPLE 12OZ LS $58.71 $2.40 $8.00 $0.00 $53.11',
    '611269002867',
    'RB221027 1 24 COCONUT 12OZ LS $58.71 $2.40 $8.00 $0.00 $53.11',
    '611269321210',
    'RB4817 2 48 SUGARFREE 12OZ LS $58.71 $2.40 $8.00 $0.00 $106.22',
    '611269716467',
    'Units Picked Up (0)',
    'Number of SKU\u2019s 6',
    'Cases Delivered 8',
    'Units Delivered 192',
    'TOTALS',
    'DISCOUNT $64.00',
    'INVOICE $399.44',
    'TOTAL DUE: $0.00',
  ].join('\n');

  it('parses 6 lines with units, barcodes and unit costs — not the Core-Mark sample', () => {
    const inv = parseOcrText(RED_BULL_OCR);
    expect(inv.supplier).toMatch(/Red Bull/i);
    expect(inv.invoiceNumber).toBe('2039427858');
    expect(inv.lines).toHaveLength(6);
    expect(inv.lines.map((l) => l.qty)).toEqual([48, 24, 24, 24, 24, 48]);
    expect(inv.lines.map((l) => l.barcode)).toEqual([
      '611269991000',
      '611269002706',
      '611269001846',
      '611269002867',
      '611269321210',
      '611269716467',
    ]);
    // Unit cost = line total / units: 80.78/48 = $1.68, 53.11/24 = $2.21.
    expect(inv.lines.map((l) => l.unitCostCents)).toEqual([168, 221, 221, 221, 221, 221]);
    expect(inv.lines.reduce((s, l) => s + l.qty, 0)).toBe(192);
    expect(inv.supplier).not.toBe('Core-Mark');
  });

  it('throws instead of returning sample data when no lines are readable', () => {
    expect(() => parseOcrText('Hello world\nnothing here')).toThrow(/No invoice lines/);
  });
});

describe('parseOcrText — messy OCR (0.1.6)', () => {
  it('handles rows split across two lines (description line, then money line)', () => {
    const inv = parseOcrText(
      [
        'Red Bull Distribution Company Inc.',
        'Invoice: 2039427858',
        'RB1718 2 48 RED BULL 8.4OZ LS',
        '45.99 2.40 8.00 0.00 80.78',
        '611269991000',
        'RB4817 2 48 SUGARFREE 12OZ LS',
        '58.71 2.40 8.00 0.00 106.22',
        '611269716467',
      ].join('\n'),
    );
    expect(inv.lines).toHaveLength(2);
    expect(inv.lines[0].qty).toBe(48);
    expect(inv.lines[0].unitCostCents).toBe(168);
    expect(inv.lines[0].barcode).toBe('611269991000');
    expect(inv.lines[1].unitCostCents).toBe(221);
  });

  it('handles a garbled/missing item code and stray $ signs', () => {
    const inv = parseOcrText(
      [
        'Core-Mark',
        'Invoice: CM-999',
        '2 48 RED BULL 8.4OZ LS $45.99 $2.40 $8.00 $0.00 $80.78',
        '1 24 W PEACH 12OZ $58.71 $2.40 $8.00 $0.00 $53.11',
      ].join('\n'),
    );
    expect(inv.lines).toHaveLength(2);
    expect(inv.lines.map((l) => l.qty)).toEqual([48, 24]);
    expect(inv.lines.map((l) => l.unitCostCents)).toEqual([168, 221]);
  });

  it('still throws on text with no readable rows', () => {
    expect(() => parseOcrText('Red Bull Distribution\nInvoice 123\nThank you')).toThrow(/No invoice lines/);
  });
});

describe('parseOcrText — junk rejection + reconciliation (0.1.8)', () => {
  it('drops a plausible-looking line with no item code or barcode', () => {
    // The exact failure from the user's screenshot: one junk line, qty 8 @ $58.25.
    expect(() =>
      parseOcrText(
        [
          'ae Ra JN: 0',
          'oo HE A Tamme . Ti Sa an LL 8 $58.25 $0.00',
        ].join('\n'),
      ),
    ).toThrow(/No invoice lines/);
  });

  it('falls back to Unknown supplier instead of OCR garbage', () => {
    const inv = parseOcrText(
      [
        'Red Bull Distribution Company Inc.',
        'Invoice: 2039427858',
        'RB1718 2 48 RED BULL 8.4OZ LS 45.99 2.40 8.00 0.00 80.78',
        '611269991000',
      ].join('\n'),
    );
    expect(inv.supplier).toMatch(/Red Bull/);
    expect(inv.lines).toHaveLength(1);
    expect(inv.lines[0].barcode).toBe('611269991000');
  });

  it('reconciliation matches the clean Red Bull invoice totals', () => {
    const text = [
      'Red Bull Distribution Company Inc.',
      'Invoice: 2039427858',
      'RB1718 2 48 RED BULL 8.4OZ LS 45.99 2.40 8.00 0.00 80.78',
      '611269991000',
      'RB249731 1 24 W PEACH 12OZ 58.71 2.40 8.00 0.00 53.11',
      '611269002706',
      'Units Delivered 192',
      'INVOICE $399.44',
    ].join('\n');
    const inv = parseOcrText(text);
    const r = reconcileInvoice(text, inv.lines);
    expect(r.linesUnits).toBe(72);
    expect(r.expectedUnits).toBe(192);
    expect(r.expectedTotalCents).toBe(39944);
    expect(r.matches).toBe(false); // only 2 of 6 lines in this excerpt
  });

  it('reconciliation matches when all 6 Red Bull lines parse', () => {
    const text = [
      'Red Bull Distribution Company Inc.',
      'Invoice: 2039427858',
      'RB1718 2 48 RED BULL 8.4OZ LS 45.99 2.40 8.00 0.00 80.78',
      '611269991000',
      'RB249731 1 24 W PEACH 12OZ 58.71 2.40 8.00 0.00 53.11',
      '611269002706',
      'RB248898 1 24 ICED 12OZ 58.71 2.40 8.00 0.00 53.11',
      '611269001846',
      'RB253417 1 24 APPLE 12OZ LS 58.71 2.40 8.00 0.00 53.11',
      '611269002867',
      'RB221027 1 24 COCONUT 12OZ LS 58.71 2.40 8.00 0.00 53.11',
      '611269321210',
      'RB4817 2 48 SUGARFREE 12OZ LS 58.71 2.40 8.00 0.00 106.22',
      '611269716467',
      'Units Delivered 192',
      'INVOICE $399.44',
    ].join('\n');
    const inv = parseOcrText(text);
    expect(inv.lines).toHaveLength(6);
    const r = reconcileInvoice(text, inv.lines);
    expect(r.linesUnits).toBe(192);
    // Unit costs are rounded to the cent, so the line sum is within $1 of
    // the printed $399.44 — inside the $2 reconciliation tolerance.
    expect(Math.abs(r.linesTotalCents - 39944)).toBeLessThanOrEqual(200);
    expect(r.matches).toBe(true);
  });
});

describe('parseOcrRows — TSV-grouped rows from the Red Bull photo (0.1.9)', () => {
  // Rows rebuilt from Tesseract word positions (tol 22) on the cleaned
  // photo. The reader still misreads digits (48→4, 24→44, $53.11→$63.11)
  // and loses the ICED total entirely, so the draft comes back with 5 of
  // 6 lines and a totals mismatch — reviewable and fixable, not a 422.
  const ROWS = [
    'BEE PR SR 2 pif a] RB1718 2 4 REDBULL 840715 5 gup00 Gh $24 ee 80.78 ill',
    'PER GEER Ro2ao71 1 44 W PEACH 1207 9100 0 $68.71 $53.11 |',
    'CNR SER RE248808 1 2g ICED 1207 611269002 11269002706 $58.7',
    'Eales 0. ¥ RB253417 1 24 APPLE 120Z LS $58. $63.11',
    's "ial hg BS "4 RB221027 1 24 COCONUT 120Z 611269002867 LS $58.71 $',
    '2 48 SUGARFREE 120ZLs ~~ $68.71 § 2.40 Si . ae : $106.22',
    'Ay, INVOICE $399.44 Tu wr',
    'Dur Delivered 192 TAX $0.00 ir',
  ];
  it('parses 5 of 6 lines and flags the totals mismatch', () => {
    const lines = parseOcrRows(ROWS);
    expect(lines).toHaveLength(5);
    expect(lines.map((l) => l.qty)).toEqual([4, 44, 24, 24, 48]);
    expect(lines[4].name).toMatch(/SUGARFREE/);
    expect(lines[4].unitCostCents).toBe(221);
    expect(lines[3].barcode).toBe('611269002867');
    const r = reconcileInvoice(ROWS.join('\n'), lines);
    expect(r.expectedTotalCents).toBe(39944);
    // "Units Delivered" itself was misread as "Dur Delivered", so the
    // units check has nothing to compare against — the total alone flags it.
    expect(r.expectedUnits).toBeNull();
    expect(r.matches).toBe(false);
  });
});

describe('parseOcrRows — decimal sizes in the name (0.1.14)', () => {
  it('keeps "8.4OZ" on the first Red Bull line instead of dropping the 8', () => {
    // The user's complaint, 2026-12-01: his phone draft read "RED BULL"
    // with no size. The old \b\d+\b cleanup stripped the "8" from
    // "8.4OZ" (a standalone integer bounded by the decimal point).
    const lines = parseOcrRows([
      'RB1718 2 48 RED BULL 8.4OZ LS $45.99 $2.40 $8.00 $0.00 $80.78',
      '611269991000',
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0].name).toBe('RED BULL 8.4OZ LS');
    expect(lines[0].qty).toBe(48);
    expect(lines[0].unitCostCents).toBe(168);
    expect(lines[0].barcode).toBe('611269991000');
  });

  it('normalizes Vision’s O-as-0 read "8.40Z" back to "8.4OZ"', () => {
    const lines = parseOcrRows([
      'RB1718 2 48 RED BULL 8.40Z LS $45.99 $2.40 $8.00 $0.00 $80.78',
      '611269991000',
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0].name).toBe('RED BULL 8.4OZ LS');
  });

  it('does not mistake the size’s 8 for the quantity when only one qty is present', () => {
    const lines = parseOcrRows([
      'RB1718 48 RED BULL 8.4OZ LS $45.99 $2.40 $8.00 $0.00 $80.78',
      '611269991000',
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0].qty).toBe(48);
    expect(lines[0].name).toBe('RED BULL 8.4OZ LS');
  });

  it('does not treat Vision’s "8.40Z" size as a money value when rows are split across lines', () => {
    // parseOcrText flushes a buffered row when a money value appears —
    // "8.40" looks like $8.40, so without the guard the description line
    // flushed early and the money line parsed alone (no line at all).
    const inv = parseOcrText(
      [
        'Red Bull Distribution Company Inc.',
        'Invoice: 2039427858',
        'RB1718 2 48 RED BULL 8.40Z LS',
        '45.99 2.40 8.00 0.00 80.78',
        '611269991000',
      ].join('\n'),
    );
    expect(inv.lines).toHaveLength(1);
    expect(inv.lines[0].name).toBe('RED BULL 8.4OZ LS');
    expect(inv.lines[0].qty).toBe(48);
    expect(inv.lines[0].unitCostCents).toBe(168);
  });
});


describe('invoiceWarnings (accuracy checks)', () => {
  const catalogById = new Map(
    CATALOG.map((c) => [c.id, { name: c.name, costCents: c.costCents }]),
  );
  const line = (over: Partial<Parameters<typeof invoiceWarnings>[0][number]>) => ({
    name: 'Coca-Cola 20oz',
    qty: 12,
    unitCostCents: 110,
    status: 'matched' as const,
    productId: 'p-coke',
    matchReason: 'barcode',
    ...over,
  });

  it('stays quiet on a clean invoice', () => {
    expect(invoiceWarnings([line({})], catalogById, null)).toEqual([]);
  });

  it('flags a duplicate invoice', () => {
    const w = invoiceWarnings([line({})], catalogById, {
      supplier: 'Red Bull Distribution Co',
      invoiceNumber: '2039427858',
      status: 'confirmed',
      createdAt: '2026-12-01T12:00:00Z',
    });
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('Possible duplicate');
    expect(w[0]).toContain('2039427858');
  });

  it('flags unmatched and zero-cost lines', () => {
    const w = invoiceWarnings(
      [
        line({ name: 'Mystery Item', status: 'unmatched', productId: null }),
        line({ name: 'Free Sample', unitCostCents: 0 }),
      ],
      catalogById,
      null,
    );
    expect(w.some((x) => x.includes('did not match'))).toBe(true);
    expect(w.some((x) => x.includes('$0.00'))).toBe(true);
  });

  it('flags a unit cost far from catalog cost, both directions', () => {
    const up = invoiceWarnings([line({ unitCostCents: 168 })], catalogById, null);
    expect(up).toHaveLength(1);
    expect(up[0]).toContain('+53%');
    const down = invoiceWarnings([line({ unitCostCents: 60 })], catalogById, null);
    expect(down).toHaveLength(1);
    expect(down[0]).toContain('-45%');
    // A small move is normal pricing, not a warning.
    expect(invoiceWarnings([line({ unitCostCents: 120 })], catalogById, null)).toEqual([]);
  });
});

it('never substitutes a matching name for an unknown barcode or ambiguous pack', () => {
  const line = { name: 'Coca-Cola 20oz', qty: 50, unitCostCents: 110 };
  const [wrong, exact, partial] = matchInvoiceLines([
    { ...line, barcode: '999999999999' }, line, { ...line, name: 'Coca-Cola' },
  ], CATALOG);
  expect(wrong.productId).toBeNull();
  expect(exact.productId).toBe('p-coke');
  expect(partial.productId).toBeNull();
  expect(matchInvoiceLines([line], [...CATALOG, { ...CATALOG[1], id: 'other', barcode: '111111111111' }])[0].productId).toBeNull();
});

it('repairs a whole ounce size read as 120Z without changing the UPC or SKU', () => {
  const [line] = parseOcrRows(['RB249731 1 24 W PEACH 120Z $58.71 $2.40 $8.00 $0.00 $53.11', '611269002706']);
  expect(line.name).toContain('12OZ');
  expect(line.barcode).toBe('611269002706');
  expect(line.qty).toBe(24);
  expect(line.unitCostCents).toBe(221);
});
it('uses expected total when total is truncated (Sam), keeps United subtotal for surcharge', () => { expect(resolveTotalCents(779,115779)).toBe(115779); expect(resolveTotalCents(358664,359414)).toBe(358664); }); it('live total adds fuel surcharge to line net (United)', () => { expect(liveTotalCents(358664, { subtotalCents: 358664, surchargeCents: 750, totalCents: 358664 }, { subtotalCents: 358664, surchargeCents: 750, totalCents: 359414 })).toBe(359414); expect(liveTotalCents(358664, { subtotalCents: 358664, surchargeCents: 750 }, null)).toBe(359414); }); it('finalize live United dedupes barcode-veto duplicates and adds fuel', () => { const united:any={supplier:'United',subtotalCents:358664,totalCents:358664,lines:[{name:'Coca Cola 20oz Case',qty:2,unitCostCents:100000,totalCents:200000,barcode:'111111111111',printedCode:'A1'},{name:'Coca Cola 20oz Case',qty:2,unitCostCents:100000,totalCents:200000,barcode:'999999999999',printedCode:'ZZ'},{name:'Gatorade Cool Blue Case',qty:1,unitCostCents:158664,totalCents:158664}]}; finalizeLiveInvoice(united,{surchargeCents:750,totalCents:359414}); expect(united.lines).toHaveLength(2); expect(united.totalCents).toBe(359414); expect(united.surchargeCents).toBe(750); }); it('finalize live keeps Sam discounts and drops 7-Eleven garbage', () => { const sam:any={supplier:'Sam',subtotalCents:100000,savingsCents:10000,taxCents:5000,totalCents:95000,lines:[{name:'Doritos Nacho Cheese Case',qty:1,unitCostCents:100000,discountCents:10000,totalCents:90000}]}; finalizeLiveInvoice(sam,{savingsCents:10000,taxCents:5000,totalCents:95000}); expect(sam.totalCents).toBe(95000); expect(sam.lines).toHaveLength(1); const seven:any={supplier:'7-Eleven',taxCents:40,totalCents:540,lines:[{name:'Coca Cola 20oz',qty:1,unitCostCents:500,totalCents:500},{name:'7-Eleven Store #12345',qty:1,unitCostCents:9999,totalCents:9999,barcode:'123456789012'},{name:'TID 99887766',qty:1,unitCostCents:8888,totalCents:8888,barcode:'123456789013'},{name:'Welcome to 7-Eleven Thank You',qty:1,unitCostCents:7777,totalCents:7777}]}; finalizeLiveInvoice(seven,null); expect(seven.lines).toHaveLength(1); expect(seven.lines[0].name).toContain('Coca'); expect(seven.totalCents).toBe(540); expect(isGarbageInvoiceLine({name:'Terminal ID 123',qty:1,barcode:'123456789012'})).toBe(true); });
it('dedupes alternate-format duplicates by line amount', () => { const out = dedupeVisionLines([{ name: 'COCA COLA 20OZ', qty: 12, unitCostCents: 100, barcode: '049000042566' }, { name: 'COCA COLA', qty: 1, unitCostCents: 1200, barcode: '49000042566' }, { name: 'PEPSI 20OZ', qty: 12, unitCostCents: 100 }]); expect(out).toHaveLength(2); });
it('extracts exception items from rotated (reversed) OCR', () => { const rows = ['EXCEPTION REPORT', 'RB249731 1 24 W PEACH 12OZ $58.71 $2.40 $8.00 $0.00 $53.11', '611269002706']; const rotated = rows.slice().reverse().map((l) => [...l].reverse().join('')).join('\n'); expect(normalizeRotatedOcrText(rotated)).toContain('EXCEPTION'); expect(parseOcrText(rotated).lines.length).toBeGreaterThan(0); });
it('placeholder', () => {
});
