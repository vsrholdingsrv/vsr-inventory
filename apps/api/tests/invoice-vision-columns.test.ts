import { describe, expect, it } from 'vitest';
import { parseVisionInvoice, reassembleColumnBlocks } from '../src/invoice';
import { groupVisionWords } from '../src/vision';

// Column-collapsed Vision shapes from the Dec 29 live retest: raw text
// held every item, but descriptions and prices arrived as separate
// column blocks, so line extraction produced only junk.
describe('column-collapsed Vision fixtures', () => {
  it('Sam: 18 descriptions then 18 prices re-zip to 18 lines', () => {
    const names = ['BASIC BX','COCA COLA 35PK','DORITOS NACHO','LAYS CLASSIC','GATORADE COOL','SNICKERS 48CT','MM PEANUT','SKITTLES 36CT','TWIX 36CT','KIT KAT 36CT','REESES 36CT','OREO 30PK','CHIPS AHOY','PRINGLES ORIG','CHEETOS CRUNCH','FRITOS ORIG','PLANTERS PEANUT','TRIDENT GUM'];
    const prices = names.map((_, i) => (10 + i) + '.25');
    const total = prices.reduce((a, p) => a + Math.round(parseFloat(p) * 100), 0);
    const text = ['SAM CLUB','12/29/2026',...names,...prices,'SUBTOTAL ' + (total / 100).toFixed(2),'TOTAL ' + (total / 100).toFixed(2)].join('\n');
    const inv = parseVisionInvoice(text, []);
    expect(inv.supplier).toContain('Sam');
    expect(inv.lines).toHaveLength(18);
    expect(inv.lines[0].name).toContain('BASIC');
    expect(inv.lines[0].unitCostCents).toBe(1025);
    expect(inv.lines[17].unitCostCents).toBe(2725);
  });
  it('7-Eleven exception: UPC, description, qty columns re-zip', () => {
    const text = ['7-ELEVEN','EXCEPTION REPORT','UPC DESCRIPTION EXPECTED NET RECEIVED','028400090516','049000050103','CHEESDZ NACHO','CAPPUCINO FRENCH VANILLA','12 10','8 8','12/29/2026'].join('\n');
    const inv = parseVisionInvoice(text, []);
    expect(inv.supplier).toBe('7-ELEVEN');
    expect(inv.lines.map((l) => l.name)).toEqual(expect.arrayContaining([expect.stringContaining('CHEESDZ'), expect.stringContaining('CAPPUCINO')]));
    expect(inv.lines.find((l) => l.name.includes('CHEESDZ'))?.qty).toBe(10);
    expect(inv.lines.find((l) => l.name.includes('CAPPUCINO'))?.qty).toBe(8);
  });
  it('United: interleaved header and numeric column, no duplicates', () => {
    const names = ['COCA COLA 20OZ','PEPSI 20OZ','GATORADE COOL BLUE','DORITOS NACHO CHEESE','SNICKERS BAR','LAYS CLASSIC CHIPS'];
    const nums = names.map((_, i) => '24 1.1' + i + ' 1.49 ' + (24 * (1.1 + i / 100)).toFixed(2));
    const text = ['UNITED 4400 INDUSTRIAL PKWY','CUSTOM SUITE 12','DISTRIBUTION LLC','INVOICE #:','DATE:','CUSTOMER:','UCD-884120','12/29/2026','VSR STORE',...names,...nums,'TOTAL 161.64'].join('\n');
    const inv = parseVisionInvoice(text, []);
    expect(inv.supplier).toBe('United Custom Distribution');
    expect(inv.invoiceNumber).toBe('UCD-884120');
    expect(inv.lines).toHaveLength(6);
    expect(new Set(inv.lines.map((l) => l.name)).size).toBe(6);
  });
  it('dense column-order words do not chain into mega-rows', () => {
    const words = [];
    for (let i = 0; i < 18; i++) words.push({ text: 'ITEM' + i, left: 50, yc: 100 + i * 18, height: 14 });
    for (let i = 0; i < 18; i++) words.push({ text: (10 + i) + '.25', left: 600, yc: 100 + i * 18, height: 14 });
    const rows = groupVisionWords(words, 3000);
    expect(rows).toHaveLength(18);
    expect(rows[0]).toBe('ITEM0 10.25');
    expect(rows[17]).toBe('ITEM17 27.25');
  });
  it('reassemble leaves ordinary mixed rows untouched', () => {
    const rows = ['COCA COLA 20OZ 24 26.40','PEPSI 20OZ 24 26.40'];
    expect(reassembleColumnBlocks(rows)).toEqual(rows);
  });
});
