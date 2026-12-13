import { describe, it, expect } from 'vitest';
import { parseSalesCsv } from '../src/salesCsv';
const head = 'transaction_id,line_id,barcode,quantity,unit_price,timestamp\n';
const row = '"order,one",1,049000050103,2,1.99,2026-12-12T12:00:00-05:00';
describe('sales CSV validation', () => {
  it('handles BOM, quoted IDs and leading-zero barcodes', () => {
    expect(parseSalesCsv('\ufeff' + head + row + '\r\n')[0]).toMatchObject({
      transactionId: 'order,one',
      barcode: '049000050103',
      qty: 2,
      priceCents: 199,
      occurredAt: '2026-12-12T17:00:00.000Z',
    });
  });
  it.each(['0', '-1', '1.5', 'Infinity'])('rejects quantity %s', (q) =>
    expect(() => parseSalesCsv(head + row.replace(',2,', `,${q},`))).toThrow(),
  );
  it.each(['1.999', 'NaN', '-1', '1e2'])('rejects money %s', (p) =>
    expect(() => parseSalesCsv(head + row.replace('1.99', p))).toThrow(),
  );
  it('rejects missing headers, duplicate IDs and timestamps without timezone', () => {
    expect(() => parseSalesCsv('barcode,quantity\n049000050103,1')).toThrow();
    expect(() => parseSalesCsv(head + row + '\n' + row)).toThrow('duplicate');
    expect(() => parseSalesCsv(head + row.replace('-05:00', ''))).toThrow(
      'timezone',
    );
  });
});
