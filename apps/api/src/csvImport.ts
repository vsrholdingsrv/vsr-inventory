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
  name: string | null;
}

export interface SalesCsvRow {
  rowNumber: number;
  barcode: string;
  name: string;
  qty: number;
  unitPriceCents: number | null;
  lineTotalCents: number | null;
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
  barcode: [
    'upc',
    'barcode',
    'item code',
    'itemcode',
    'plu',
    'sku',
    'item number',
    'item #',
    'code',
  ],
  qty: [
    'qty',
    'quantity',
    'units',
    'units sold',
    'qty sold',
    'sold',
    'count',
    'quantity sold',
  ],
  unitPrice: [
    'price',
    'unit price',
    'retail',
    'retail price',
    'each',
    'sell price',
    'selling price',
  ],
  lineTotal: [
    'total',
    'extended',
    'extended price',
    'amount',
    'sales',
    'line total',
    'total sales',
    'revenue',
    'ext price',
  ],
  name: [
    'name',
    'description',
    'item',
    'item name',
    'product',
    'product name',
    'item description',
  ],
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
  };
  const used = new Set<string>();
  // Exact synonym match first, in a fixed priority order so 'total'
  // never steals the unit-price column and vice versa.
  for (const key of [
    'barcode',
    'qty',
    'lineTotal',
    'unitPrice',
    'name',
  ] as const) {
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
      mapping: {
        barcode: null,
        qty: null,
        unitPrice: null,
        lineTotal: null,
        name: null,
      },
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
    else if (!/^\d{6,14}$/.test(barcode))
      error = `Barcode "${barcode}" does not look like a UPC`;
    else if (qty === null) error = 'Quantity is not a number';
    else if (qty <= 0) error = 'Quantity must be more than zero';
    rows.push({
      rowNumber: r + 1,
      barcode,
      name: iName >= 0 ? (cells[iName] ?? '').trim() : '',
      qty: qty ?? 0,
      unitPriceCents,
      lineTotalCents,
      error,
    });
  }
  if (rows.length === 0) {
    return {
      headers,
      mapping,
      rows,
      fatal: 'The file has a header but no sales rows.',
    };
  }
  return { headers, mapping, rows, fatal: null };
}
