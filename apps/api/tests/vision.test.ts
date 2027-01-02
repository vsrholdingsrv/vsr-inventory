import { describe, it, expect, vi } from 'vitest';
import { readInvoiceWithVision, readInvoiceWithVisionTiled, mergeStripRows, groupVisionWords } from '../src/vision';
import { parseOcrRows, reconcileInvoice } from '../src/invoice';

// Build a Vision-shaped response from exact invoice text: one word per
// token, laid out in rows, the way DOCUMENT_TEXT_DETECTION returns them.
function visionResponse(rows: string[][]) {
  const blocks: any[] = [];
  let y = 100;
  const allText: string[] = [];
  for (const row of rows) {
    let x = 50;
    const words: any[] = [];
    for (const token of row) {
      const w = token.length * 9;
      words.push({
        boundingBox: {
          vertices: [
            { x, y },
            { x: x + w, y },
            { x: x + w, y: y + 22 },
            { x, y: y + 22 },
          ],
        },
        symbols: token.split('').map((ch) => ({ text: ch })),
      });
      x += w + 14;
    }
    allText.push(row.join(' '));
    blocks.push({ paragraphs: [{ words }] });
    y += 60;
  }
  return {
    responses: [
      {
        fullTextAnnotation: {
          text: allText.join('\n'),
          pages: [{ width: 1290, height: 1720, blocks }],
        },
      },
    ],
  };
}

const ROWS = [
  ['Red', 'Bull', 'Distribution', 'Company', 'Inc.'],
  ['Invoice:', '2039427858'],
  ['RB1718', '2', '48', 'RED', 'BULL', '8.4OZ', 'LS', '$45.99', '$2.40', '$8.00', '$0.00', '$80.78'],
  ['611269991000'],
  ['RB249731', '1', '24', 'W', 'PEACH', '12OZ', '$58.71', '$2.40', '$8.00', '$0.00', '$53.11'],
  ['611269002706'],
  ['RB248898', '1', '24', 'ICED', '12OZ', '$58.71', '$2.40', '$8.00', '$0.00', '$53.11'],
  ['611269001846'],
  ['RB253417', '1', '24', 'APPLE', '12OZ', 'LS', '$58.71', '$2.40', '$8.00', '$0.00', '$53.11'],
  ['611269002867'],
  ['RB221027', '1', '24', 'COCONUT', '12OZ', 'LS', '$58.71', '$2.40', '$8.00', '$0.00', '$53.11'],
  ['611269321210'],
  ['RB4817', '2', '48', 'SUGARFREE', '12OZ', 'LS', '$58.71', '$2.40', '$8.00', '$0.00', '$106.22'],
  ['611269716467'],
  ['Units', 'Delivered', '192'],
  ['INVOICE', '$399.44'],
];

describe('Google Vision invoice read (0.1.10)', () => {
  it('reads all 6 Red Bull lines exactly', async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => visionResponse(ROWS),
    });
    const read = await readInvoiceWithVision('aGVsbG8=', 'test-key', fetchFn as any);
    expect(read.text).toContain('2039427858');
    const lines = parseOcrRows(read.rows);
    expect(lines).toHaveLength(6);
    expect(lines.map((l) => l.qty)).toEqual([48, 24, 24, 24, 24, 48]);
    expect(lines.map((l) => l.unitCostCents)).toEqual([168, 221, 221, 221, 221, 221]);
    expect(lines.map((l) => l.barcode)).toEqual([
      '611269991000',
      '611269002706',
      '611269001846',
      '611269002867',
      '611269321210',
      '611269716467',
    ]);
    const r = reconcileInvoice(read.text, lines);
    expect(r.linesUnits).toBe(192);
    expect(r.matches).toBe(true);
  });

  it('attaches each barcode to its own item when barcode lines sit tight under the next row (0.1.11)', async () => {
    // Same 6 lines, but every barcode line is placed 12px above the
    // NEXT item row (48px below its own) — the real-photo geometry that
    // shifted every barcode down one line live (PEACH got the 8.4oz
    // barcode, ICED got PEACH's). Word boxes are 22px tall, so yc = y+11.
    const tight: { y: number; tokens: string[] }[] = [
      { y: 100, tokens: ['Red', 'Bull', 'Distribution', 'Company', 'Inc.'] },
      { y: 160, tokens: ['Invoice:', '2039427858'] },
      { y: 300, tokens: ['RB1718', '2', '48', 'RED', 'BULL', '8.4OZ', 'LS', '$45.99', '$2.40', '$8.00', '$0.00', '$80.78'] },
      { y: 348, tokens: ['611269991000'] },
      { y: 360, tokens: ['RB249731', '1', '24', 'W', 'PEACH', '12OZ', '$58.71', '$2.40', '$8.00', '$0.00', '$53.11'] },
      { y: 408, tokens: ['611269002706'] },
      { y: 420, tokens: ['RB248898', '1', '24', 'ICED', '12OZ', '$58.71', '$2.40', '$8.00', '$0.00', '$53.11'] },
      { y: 468, tokens: ['611269001846'] },
      { y: 480, tokens: ['RB253417', '1', '24', 'APPLE', '12OZ', 'LS', '$58.71', '$2.40', '$8.00', '$0.00', '$53.11'] },
      { y: 528, tokens: ['611269002867'] },
      { y: 540, tokens: ['RB221027', '1', '24', 'COCONUT', '12OZ', 'LS', '$58.71', '$2.40', '$8.00', '$0.00', '$53.11'] },
      { y: 588, tokens: ['611269321210'] },
      { y: 600, tokens: ['RB4817', '2', '48', 'SUGARFREE', '12OZ', 'LS', '$58.71', '$2.40', '$8.00', '$0.00', '$106.22'] },
      { y: 648, tokens: ['611269716467'] },
      { y: 700, tokens: ['Units', 'Delivered', '192'] },
      { y: 760, tokens: ['INVOICE', '$399.44'] },
    ];
    const blocks: any[] = [];
    const allText: string[] = [];
    for (const row of tight) {
      let x = 50;
      const words: any[] = [];
      for (const token of row.tokens) {
        const w = token.length * 9;
        words.push({
          boundingBox: {
            vertices: [
              { x, y: row.y },
              { x: x + w, y: row.y },
              { x: x + w, y: row.y + 22 },
              { x, y: row.y + 22 },
            ],
          },
          symbols: token.split('').map((ch) => ({ text: ch })),
        });
        x += w + 14;
      }
      allText.push(row.tokens.join(' '));
      blocks.push({ paragraphs: [{ words }] });
    }
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        responses: [
          {
            fullTextAnnotation: {
              text: allText.join('\n'),
              pages: [{ width: 1290, height: 1720, blocks }],
            },
          },
        ],
      }),
    });
    const read = await readInvoiceWithVision('aGVsbG8=', 'test-key', fetchFn as any);
    const lines = parseOcrRows(read.rows);
    expect(lines).toHaveLength(6);
    expect(lines.map((l) => l.barcode)).toEqual([
      '611269991000',
      '611269002706',
      '611269001846',
      '611269002867',
      '611269321210',
      '611269716467',
    ]);
    expect(lines.map((l) => l.name)).toEqual([
      // v0.1.14: the size survives now — the old \b\d+\b cleanup dropped
      // the "8" from "8.4OZ" and the first line read "RED BULL" with no
      // size at all on the user's phone.
      'RED BULL 8.4OZ LS',
      'W PEACH 12OZ',
      'ICED 12OZ',
      'APPLE 12OZ LS',
      'COCONUT 12OZ LS',
      'SUGARFREE 12OZ LS',
    ]);
  });

  it('throws a clear error when Vision fails', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: false, status: 403 });
    await expect(readInvoiceWithVision('aGVsbG8=', 'bad-key', fetchFn as any)).rejects.toThrow(
      /Vision request failed/,
    );
  });

  it('throws when Vision rejects the image format — HEIC photos (0.1.12)', async () => {
    // Proven live 2026-11-30: an iPhone HEIC photo sent to Vision comes
    // back as a per-response error, not a 200 with text. The reader must
    // fail loudly here so the route falls back knowingly — the web now
    // sends a cleaned PNG instead, so this path should never be hit from
    // the app, but a silent empty read would recreate the garbage draft.
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        responses: [{ error: { code: 3, message: 'Request contains an invalid image.' } }],
      }),
    });
    await expect(readInvoiceWithVision('aGVsbG8=', 'test-key', fetchFn as any)).rejects.toThrow(
      /Google Vision error: Request contains an invalid image/,
    );
  });

  it('groups words into rows by vertical band', () => {
    const rows = groupVisionWords(
      [
        { text: 'RB1718', left: 50, yc: 100 },
        { text: '48', left: 150, yc: 102 },
        { text: '$80.78', left: 400, yc: 99 },
        { text: 'RB249731', left: 50, yc: 160 },
        { text: '24', left: 150, yc: 161 },
      ],
      1720,
    );
    expect(rows).toEqual(['RB1718 48 $80.78', 'RB249731 24']);
  });

  it('keeps a barcode line out of the next item row (0.1.11)', () => {
    // Real-photo geometry: the barcode printed under RB1718 sits 48px
    // below its own row but only 12px above the next item row — inside
    // the 14px row tolerance, so the old grouping glued it to PEACH.
    const rows = groupVisionWords(
      [
        { text: 'RB1718', left: 50, yc: 111 },
        { text: '48', left: 150, yc: 112 },
        { text: '$80.78', left: 400, yc: 110 },
        { text: '611269991000', left: 50, yc: 159 },
        { text: 'RB249731', left: 50, yc: 171 },
        { text: '24', left: 150, yc: 172 },
      ],
      1720,
    );
    expect(rows).toEqual(['RB1718 48 $80.78', '611269991000', 'RB249731 24']);
  });
  it('groups rotated exception OCR by column band', () => { const w = (text: string, yc: number, xc: number) => ({ text, left: xc - 10, yc, xc, width: 20, height: 120, dx: 0, dy: 120 }); expect(groupVisionWords([w('EXCEPTION', 100, 900), w('REPORT', 260, 900), w('RB249731', 100, 800), w('24', 260, 800), w('$53.11', 400, 800), w('611269002706', 100, 700)], 1720)).toEqual(['EXCEPTION REPORT', 'RB249731 24 $53.11', '611269002706']);
  });
});

describe('tiled Vision OCR', () => {
  it('merges overlapping strips without duplicating the overlap', () => {
    const a = ['HDR', '1 111 AAA COLA 12OZ $10.00', '2 222 BBB COLA 12OZ $20.00', '3 333 CCC COLA 12OZ $30.00'];
    const b = ['2 222 BBB COLA 12OZ $20.00', '3 333 CCC COLA 12OZ $30.00', '4 444 DDD COLA 12OZ $40.00'];
    expect(mergeStripRows([a, b])).toEqual([...a, '4 444 DDD COLA 12OZ $40.00']);
  });
  it('does not collapse a similar line with a different barcode', () => {
    const a = ['1 111111111111 AAA COLA 12OZ $10.00'];
    const b = ['1 222222222222 AAA COLA 12OZ $10.00', 'TOTAL $20.00'];
    expect(mergeStripRows([a, b])).toHaveLength(3);
  });
  it('header text from full read, rows from strips, strip failure tolerated', async () => {
    const fetchFn = vi.fn(async (_url: any, init: any) => {
      const content = JSON.parse(init.body).requests[0].image.content;
      if (content === 'BAD') return { ok: false, status: 500, json: async () => ({}) } as any;
      const text = content === 'FULL'
        ? 'Acme Wholesale Inc Invoice 12345 Total $60.00'
        : content === 'S1' ? 'HDR LINE\n1 111 AAA COLA $10.00\n2 222 BBB COLA $20.00'
        : '2 222 BBB COLA $20.00\n3 333 CCC COLA $30.00\nTOTAL $60.00';
      return { ok: true, json: async () => ({ responses: [{ fullTextAnnotation: { text, pages: [] } }] }) } as any;
    });
    const out = await readInvoiceWithVisionTiled('FULL', ['S1', 'BAD', 'S2'], 'k', fetchFn as any);
    expect(out.text).toContain('Acme Wholesale');
    expect(out.rows).toEqual(['HDR LINE', '1 111 AAA COLA $10.00', '2 222 BBB COLA $20.00', '3 333 CCC COLA $30.00', 'TOTAL $60.00']);
  });
});

describe("strip merge repeated rows", () => { it("does not swallow a whole strip", () => { const r=(n:number)=>"BASIC BX ITEM"+n+" 1"+n+".00"; const a=[1,2,3,4,5,6].map(r); const b=[4,5,6,7,8,9].map(r); expect(mergeStripRows([a,b])).toHaveLength(9); }); });
