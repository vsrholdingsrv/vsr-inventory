import { parse } from 'csv-parse/sync';
import { createHash } from 'node:crypto';
import { z } from 'zod';
export interface SaleRow {
  transactionId: string;
  lineId: string;
  barcode: string;
  qty: number;
  priceCents: number;
  occurredAt: string;
  fingerprint: string;
}
export const sha = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const columns = [
  'transaction_id',
  'line_id',
  'barcode',
  'quantity',
  'unit_price',
  'timestamp',
];
export function parseSalesCsv(csv: string): SaleRow[] {
  if (Buffer.byteLength(csv) > 2_000_000) throw new Error('CSV exceeds 2 MB');
  const records = parse(csv, {
    bom: true,
    skip_empty_lines: true,
    trim: true,
    columns: (header: string[]) => {
      if (
        header.length !== columns.length ||
        columns.some((c) => !header.includes(c)) ||
        new Set(header).size !== header.length
      )
        throw new Error(`Required columns: ${columns.join(',')}`);
      return header;
    },
    max_record_size: 10000,
  }) as Record<string, string>[];
  if (!records.length || records.length > 5000)
    throw new Error('Import between 1 and 5,000 rows');
  const seen = new Set<string>();
  const timestamps = new Map<string, string>();
  return records.map((r, i) => {
    const error = (m: string): never => {
      throw new Error(`Row ${i + 2}: ${m}`);
    };
    if (
      !r.transaction_id ||
      r.transaction_id.length > 120 ||
      !r.line_id ||
      r.line_id.length > 80
    )
      error(
        'transaction_id and line_id are required (maximum 120 / 80 characters)',
      );
    if (!/^\d{8,14}$/.test(r.barcode))
      error('barcode must contain 8–14 digits; preserve leading zeros');
    if (
      !/^\d+$/.test(r.quantity) ||
      Number(r.quantity) < 1 ||
      Number(r.quantity) > 100000
    )
      error('quantity must be a positive whole number up to 100000');
    if (!/^\d{1,6}(\.\d{1,2})?$/.test(r.unit_price))
      error('unit_price must be dollars with at most two decimal places');
    if (
      !z.string().datetime({ offset: true }).safeParse(r.timestamp).success ||
      !Number.isFinite(Date.parse(r.timestamp))
    )
      error('timestamp must be ISO 8601 with a timezone');
    const [d, c = ''] = r.unit_price.split('.');
    const priceCents = Number(d) * 100 + Number(c.padEnd(2, '0'));
    if (priceCents * Number(r.quantity) > 2_000_000_000)
      error('line total is too large');
    const key = JSON.stringify([r.transaction_id, r.line_id]);
    if (seen.has(key))
      error('duplicate transaction_id + line_id inside this file');
    seen.add(key);
    const data = {
      transactionId: r.transaction_id,
      lineId: r.line_id,
      barcode: r.barcode,
      qty: Number(r.quantity),
      priceCents,
      occurredAt: new Date(r.timestamp).toISOString(),
    };
    if (
      timestamps.has(data.transactionId) &&
      timestamps.get(data.transactionId) !== data.occurredAt
    )
      error('All lines of one transaction must use the same timestamp');
    timestamps.set(data.transactionId, data.occurredAt);
    return { ...data, fingerprint: sha(JSON.stringify(data)) };
  });
}
