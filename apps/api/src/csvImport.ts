/**
 * csvImport.ts — CSV sales-report parsing (v0.5.0).
 *
 * Pure functions, no DB: split CSV text (quoted fields, CRLF), guess
 * which columns are barcode / qty / price / total / name from common
 * POS report headers, and turn rows into sale lines. The route layer
 * matches barcodes to the catalog and applies the zero-stock floor —
 * the same rules as live Commander ingest.
 */

export interface ColumnMapping {
  barcode: string | null;
  qty: string | null;
  unitPrice: string | null;
  lineTotal: string | null;
  name: string | null; transactionDate: string | null; transactionId: string | null;
}

export interface SalesCsvRow {
  rowNumber: number;
  barcode: string;
  name: string;
  qty: number;
  unitPriceCents: number | null;
  lineTotalCents: number | null;
  transactionDate: string | null;
  transactionId: string | null;
  error: string | null;
}

export interface ParsedSalesCsv {
  headers: string[];
  mapping: ColumnMapping;
  rows: SalesCsvRow[];
  /** Fatal problem (no header, missing barcode/qty column, empty file). */
  fatal: string | null;
}

/** Split CSV text into rows of fields. Handles quotes and CRLF. */
export function splitCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}

const SYNONYMS: Record<keyof ColumnMapping, string[]> = {
  barcode: ['upc', 'barcode', 'item code', 'itemcode', 'plu', 'sku', 'item number', 'item #', 'code'],
  qty: ['qty', 'quantity', 'units', 'units sold', 'qty sold', 'sold', 'count', 'quantity sold'],
  unitPrice: ['price', 'unit price', 'retail', 'retail price', 'each', 'sell price', 'selling price'],
  lineTotal: ['total', 'extended', 'extended price', 'amount', 'sales', 'line total', 'total sales', 'revenue', 'ext price'],
  transactionDate: ['date', 'transaction date', 'sale date', 'sold at', 'transaction time', 'datetime', 'timestamp'],
  transactionId: ['transaction id', 'txn id', 'receipt id', 'receipt number', 'order id', 'invoice id'],
  name: ['name', 'description', 'item', 'item name', 'product', 'product name', 'item description'],
};

function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
}

/** Guess the column mapping from header names. User can override. */
export function detectMapping(headers: string[]): ColumnMapping {
  const mapping: ColumnMapping = {
    barcode: null,
    qty: null,
    unitPrice: null,
    lineTotal: null,
    name: null,
    transactionDate: null,
    transactionId: null,
  };
  const used = new Set<string>();
  // Exact synonym match first, in a fixed priority order so 'total'
  // never steals the unit-price column and vice versa.
  for (const key of ['barcode', 'qty', 'lineTotal', 'unitPrice', 'name', 'transactionDate', 'transactionId'] as const) {
    for (const header of headers) {
      if (used.has(header)) continue;
      if (SYNONYMS[key].includes(normalizeHeader(header))) {
        mapping[key] = header;
        used.add(header);
        break;
      }
    }
  }
  return mapping;
}

function parseMoneyCents(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const cleaned = raw.replace(/[$,\s]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

function parseQty(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw.replace(/[,\s]/g, ''));
  if (!Number.isFinite(n)) return null;
  return Math.round(n);
}

/**
 * Parse a sales CSV. `override` replaces detected columns (header
 * names as they appear in the file). Rows that cannot be read come
 * back with `error` set instead of being silently dropped.
 */
export function parseSalesCsv(
  text: string,
  override?: Partial<ColumnMapping>,
): ParsedSalesCsv {
  const table = splitCsv(text);
  if (table.length === 0) {
    return {
      headers: [],
      mapping: { barcode: null, qty: null, unitPrice: null, lineTotal: null, name: null, transactionDate: null, transactionId: null },
      rows: [],
      fatal: 'The file is empty.',
    };
  }
  const headers = table[0].map((h) => h.trim());
  const mapping: ColumnMapping = { ...detectMapping(headers), ...override };
  if (!mapping.barcode || !headers.includes(mapping.barcode)) {
    return {
      headers,
      mapping,
      rows: [],
      fatal:
        'Could not find a barcode/UPC column. Pick which column holds the UPC and preview again.',
    };
  }
  if (!mapping.qty || !headers.includes(mapping.qty)) {
    return {
      headers,
      mapping,
      rows: [],
      fatal:
        'Could not find a quantity column. Pick which column holds units sold and preview again.',
    };
  }
  const idx = (header: string | null) =>
    header ? headers.indexOf(header) : -1;
  const iBarcode = idx(mapping.barcode);
  const iQty = idx(mapping.qty);
  const iPrice = idx(mapping.unitPrice);
  const iTotal = idx(mapping.lineTotal);
  const iName = idx(mapping.name);
  const iDate = idx(mapping.transactionDate);
  const iTxn = idx(mapping.transactionId);

  const rows: SalesCsvRow[] = [];
  for (let r = 1; r < table.length; r++) {
    const cells = table[r];
    const barcode = (cells[iBarcode] ?? '').replace(/[\s-]/g, '').trim();
    const qty = parseQty(cells[iQty]);
    const unitPriceCents = iPrice >= 0 ? parseMoneyCents(cells[iPrice]) : null;
    let lineTotalCents = iTotal >= 0 ? parseMoneyCents(cells[iTotal]) : null;
    if (lineTotalCents === null && unitPriceCents !== null && qty !== null) {
      lineTotalCents = unitPriceCents * qty;
    }
    let error: string | null = null;
    if (!barcode) error = 'Missing barcode';
    else if (!/^\d{6,14}$/.test(barcode)) error = `Barcode "${barcode}" does not look like a UPC`;
    else if (qty === null) error = 'Quantity is not a number';
    else if (qty <= 0) error = 'Quantity must be more than zero';
    rows.push({
      rowNumber: r + 1,
      barcode,
      name: iName >= 0 ? (cells[iName] ?? '').trim() : '',
      qty: qty ?? 0,
      unitPriceCents,
      lineTotalCents,
      transactionDate: parseTransactionDate(iDate >= 0 ? cells[iDate] : undefined),
      transactionId: iTxn >= 0 ? (cells[iTxn] ?? "").trim() || null : null,
      error,
    });
  }
  if (rows.length === 0) {
    return { headers, mapping, rows, fatal: 'The file has a header but no sales rows.' };
  }
  return { headers, mapping, rows, fatal: null };
}

export function parseTransactionDate(value: string | undefined): string | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (us) return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}
export interface PreviousImportLine {
  importId: string;
  fileName: string | null;
  barcode: string;
  quantity: number;
  unitPriceCents: number | null;
  transactionDate: string | null;
  transactionId: string | null;
}
export interface ImportOverlap {
  reason: 'transaction_id' | 'date_sku' | 'identical_rows';
  overlappingRows: number;
  previousImportId: string;
  previousFileName: string | null;
  message: string;
}
export function findImportOverlap(rows: Array<Pick<SalesCsvRow, "barcode" | "qty" | "unitPriceCents" | "transactionDate" | "transactionId"> & { error?: string | null }>, previous: PreviousImportLine[]): ImportOverlap | null {
  const valid = rows.filter((r) => !r.error && r.barcode);
  if (!valid.length || !previous.length) return null;
  const make = (reason: ImportOverlap['reason'], count: number, line: PreviousImportLine, detail: string): ImportOverlap => ({
    reason, overlappingRows: count, previousImportId: line.importId, previousFileName: line.fileName,
    message: `Overlapping sales import blocked: ${count} row(s) ${detail} a previous completed import for this store${line.fileName ? ` (${line.fileName})` : ''}. Import a file covering only new sales so stock is not double-counted.`,
  });
  const byTxn = new Map(previous.filter((l) => l.transactionId).map((l) => [l.transactionId as string, l]));
  const txnHits = valid.filter((r) => r.transactionId && byTxn.has(r.transactionId));
  if (txnHits.length) return make('transaction_id', txnHits.length, byTxn.get(txnHits[0].transactionId as string)!, 'share transaction IDs with');
  const dateKey = (d: string | null, b: string, q: number) => `${d}|${b}|${q}`;
  const byDate = new Map(previous.filter((l) => l.transactionDate).map((l) => [dateKey(l.transactionDate, l.barcode, l.quantity), l]));
  const dateHits = valid.filter((r) => r.transactionDate && byDate.has(dateKey(r.transactionDate, r.barcode, r.qty)));
  if (dateHits.length) return make('date_sku', dateHits.length, byDate.get(dateKey(dateHits[0].transactionDate, dateHits[0].barcode, dateHits[0].qty))!, 'overlap transaction dates and SKUs already covered by');
  if (valid.some((r) => r.transactionDate || r.transactionId)) return null;
  const rowKey = (b: string, q: number, p: number | null) => `${b}|${q}|${p ?? ''}`;
  const incoming = valid.map((r) => rowKey(r.barcode, r.qty, r.unitPriceCents)).sort().join(';');
  const groups = new Map<string, PreviousImportLine[]>();
  for (const line of previous) groups.set(line.importId, [...(groups.get(line.importId) ?? []), line]);
  for (const lines of groups.values()) {
    const prevKey = lines.map((l) => rowKey(l.barcode, l.quantity, l.unitPriceCents)).sort().join(';');
    if (lines.length === valid.length && prevKey === incoming) return make('identical_rows', valid.length, lines[0], 'are identical to rows in');
  }
  return null;
}
