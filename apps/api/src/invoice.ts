 /** invoice OCR intake.
 *
 * *** DRAFT-ONLY — NEVER AUTO-POSTS ***
 * An OCR result becomes an invoice_scans row in status 'draft' with one
 * invoice_lines row per extracted line. Nothing touches the inventory
 * ledger at scan time. Only an explicit human confirm call
 * (POST /invoices/:id/confirm) turns confirmed + matched lines into
 * 'receive' movements — and only the lines the human confirmed.
 * Unmatched lines can never be confirmed; confirming zero lines is rejected.
 */

export interface InvoiceLineInput {
  name: string;
  barcode?: string;
  qty: number;
  unitCostCents: number;
  totalCents?: number;
  discountCents?: number;
  note?: string;
}

export interface ExtractedInvoice {
  supplier: string;
  invoiceNumber: string;
  invoiceDate?: string;
  subtotalCents?: number;
  taxCents?: number;
  surchargeCents?: number;
  savingsCents?: number;
  totalCents?: number;
  expectedTotalCents?: number;
  grandTotalCents?: number;
  candidateTotals?: Array<{label:string;amountCents:number;kind:string}>;
  lines: InvoiceLineInput[];
}

/** Any OCR engine behind invoice intake must satisfy this shape. */
export interface OcrProvider {
  extract(image: Buffer | string): Promise<ExtractedInvoice>;
}

/**
 * Default provider until a real OCR engine is wired in: refuses to guess.
 * Callers surface the error and ask for a manual entry instead.
 */
export class StubOcrProvider implements OcrProvider {
  async extract(_image?: Buffer | string): Promise<ExtractedInvoice> {
    throw new Error(
      'No OCR provider configured (OCR_PROVIDER=stub). ' +
        'Wire in a real OCR engine or use OCR_PROVIDER=sample for the demo invoice.',
    );
  }
}

/**
 * Demo provider: returns a fixed Core-Mark sample invoice matching 5 of the
 * seeded demo SKUs by barcode, plus one unknown line to exercise the
 * unmatched path. No image is read; the argument is ignored.
 */
export class SampleInvoiceProvider implements OcrProvider {
  async extract(_image?: Buffer | string): Promise<ExtractedInvoice> {
    return {
      supplier: 'Core-Mark',
      invoiceNumber: 'CM-2026-1125-0042',
      lines: [
        { name: 'Coca-Cola 20oz', barcode: '049000050103', qty: 24, unitCostCents: 110 },
        { name: 'Gatorade Cool Blue 20oz', barcode: '052000032137', qty: 24, unitCostCents: 120 },
        { name: 'Doritos Nacho Cheese 2.75oz', barcode: '028400090516', qty: 12, unitCostCents: 135 },
        { name: 'Snickers Bar 1.86oz', barcode: '040000001017', qty: 24, unitCostCents: 95 },
        { name: 'Bottled Water 16.9oz', barcode: '085239010202', qty: 48, unitCostCents: 45 },
        // Unknown to the catalog on purpose: exercises the unmatched path.
        { name: 'Mystery Energy Drink 16oz', barcode: '099999999999', qty: 12, unitCostCents: 150 },
      ],
    };
  }
}

/**
 * Parse OCR text (from Tesseract.js in the browser) into an invoice.
 * The browser reads the photo and sends the *text* — the server never
 * guesses from a photo it cannot read, and never falls back to the demo
 * invoice: 0 parsed lines is an error, not sample data.
 *
 * Handles the distributor table format seen on real invoices, e.g. Red Bull:
 *   RB1718  2  48  RED BULL 8.4OZ LS  $45.99  $2.40  $8.00  $0.00  $80.78
 *   611269991000
 * Columns are code, cases, UNITS, description, price/case, deposit, discount,
 * sugar, line TOTAL. Stock moves in units, so qty = UNITS and
 * unit cost = line total / units (discount/deposit already in the total).
 * The 12-digit barcode usually sits on the line under the description.
 */
function extractInvoiceHeaderOriginal(text: string): {
  supplier: string;
  invoiceNumber: string;
} {
  const rawLines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\$/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const supplierLine =
    rawLines.find((l) => /distribution|company/i.test(l) && l.length < 80) ??
    rawLines[0] ??
    'Unknown supplier';
  // OCR garbage ("ae Ra JN: 0") is worse than no supplier: only trust a
  // supplier line that contains a real word (5+ letters).
  const supplierCandidate = supplierLine.replace(/\s+/g, ' ').trim();
  const supplier = /[A-Za-z]{5,}/.test(supplierCandidate)
    ? supplierCandidate
    : 'Unknown supplier';
  const invoiceMatch = text.match(/invoice[:\s#]*([A-Za-z0-9][A-Za-z0-9-]{4,})/i);
  const invoiceNumber =
    invoiceMatch && /\d{5,}/.test(invoiceMatch[1]) ? invoiceMatch[1] : '';
  return { supplier, invoiceNumber };
}

/**
 * Parse already-grouped invoice rows into lines. Each row is one table
 * row — either a Tesseract text line (pasted text) or a row rebuilt from
 * TSV word positions (photo scan), which keeps a row's code, quantities,
 * description and money values together even when Tesseract's plain text
 * scatters them across lines.
 *
 * Tolerant row parse: last money value is the line total; the quantities
 * are the first two integers AFTER the item code (cases + UNITS — stock
 * moves in units), or the first two integers in the row when there is no
 * code; everything between them and the money tail is the description.
 * The item code is optional — OCR often drops or garbles it.
 */
function parseOcrRowsOriginal(rows: string[]): InvoiceLineInput[] {
  const SKIP = /^(totals?|discount|invoice|deposit|tax|total due|units picked|number of sku|cases delivered|units delivered|id\s+qty|route:|load sheet|salesman:|cust#|terms:|po#|for billing|your signature|printed signature)/i;
  const lines: InvoiceLineInput[] = [];
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i];
    if (SKIP.test(line)) continue;
    // Totals/summary block: these phrases never appear in a real item row,
    // wherever they sit in a merged line — drop the whole line.
    if (/number of sku|units picked|units delivered|cases delivered|total due|check:|c\. applied|roa:/i.test(line)) continue;
    // A bare 12-digit line is a barcode for the previous item, not a line.
    if (/^\d{12}$/.test(line)) continue;

    // Sanity guards (a folded/angled photo misreads digits badly, e.g. 48
    // as "4s" and $58.71 as $68.71): a row is only trusted if it has at
    // least 2 money values, qty 1–999, and a unit cost between $0.05 and
    // $200. Rows failing these are dropped — a wrong draft line is worse
    // than no draft line, and the draft is review-only either way.
    const moneys = [...line.matchAll(/((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})(?![A-Za-z])/g)].map((m) =>
      Number(m[1].replace(/,/g, '')),
    );
    // OCR also mangles money into dollar-prefixed integers ("$58.71" →
    // "$58", "$2.40" → "$24"). Those are not usable as a total, but they
    // still count as evidence that the row carries money — a row whose
    // only decimal money is its total would otherwise be dropped.
    const moneyishCount =
      moneys.length +
      [...line.matchAll(/\$\s*\d{1,3}(?:,\d{3})*(?!\.\d)/g)].length;
    if (moneyishCount < 2 || moneys.length < 1) continue;
    const total = moneys[moneys.length - 1];
    // Head = everything before the first money value. A decimal size
    // ("8.40Z") is not money — the (?![A-Za-z]) guard above is what keeps
    // the head from being cut off at the size (v0.1.14).
    const firstMoneyIdx = line.search(/(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}(?![A-Za-z])/);
    const head = line.slice(0, firstMoneyIdx).trim();
    // Quantities live right after the item code: "RB1718 2 48 …" → cases 2,
    // units 48. Reading ints from the whole head misfires on TSV rows,
    // whose junk prefix carries the code's own digits ("RB1718" → 1718)
    // and mangled description digits ("840715").
    const codeMatch = head.match(/[A-Za-z]{1,4}\d{2,}/);
    const qtyRegion = codeMatch
      ? head.slice(codeMatch.index! + codeMatch[0].length)
      : head;
    // An integer that is the whole part of a decimal size ("8" in "8.4OZ")
    // is not a quantity — exclude it, or a row with only one quantity
    // would take the size's "8" as its units.
    const intTokens = [...qtyRegion.matchAll(/\b(\d+)\b(?!\.\d)/g)].map((m) => m[1]);
    const ints = intTokens.map(Number);
    if (ints.length === 0 || !Number.isFinite(total) || total <= 0) continue;
    const qty = ints.length >= 2 ? ints[1] : ints[0];
    // No integer longer than 4 digits among the quantity candidates — a
    // barcode fragment leaking into the quantities. (Later ints in the
    // region, like a mangled "840715" from "8.4OZ", are description noise
    // and are ignored.)
    if (intTokens.slice(0, 2).some((t) => t.length > 4)) continue;
    if (qty < 1 || qty > 999) continue;
    const unitCostCents = Math.round((total * 100) / qty);
    if (unitCostCents < 5 || unitCostCents > 20000) continue;
    // Description: from the item code onward, minus the code and the two
    // qty integers. Junk before the code (TSV row prefixes) is dropped.
    let descSource = codeMatch
      ? head.slice(codeMatch.index!)
      : head;
    let desc = descSource
      .replace(/^[A-Za-z]{1,4}[\d-]{2,}\s+/, '')
      // Strip stray integers from the description (leaked quantities), but
      // never the whole part of a decimal size: "8.4OZ" must keep its "8"
      // (v0.1.14 — the old strip dropped it and the first line read
      // "RED BULL" with no size at all).
      .replace(/\b\d+\b(?!\.\d)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    desc = cleanDescription(desc);
    // Vision reads the letter O in a size as the digit 0 ("8.4OZ" →
    // "8.40Z"). Handle whole sizes such as 120Z too, without rewriting embedded SKU codes.
    desc = desc.replace(/\b(\d+(?:\.\d+)?)0(Z)\b/gi, '$1O$2');
    if (!/[A-Za-z]{3,}/.test(desc)) continue;
    // Barcode: a 12-digit token in this line, or the bare line after it.
    const inLineBarcode = line.match(/\b(\d{12})\b/);
    const barcode =
      inLineBarcode?.[1] ??
      (/^\d{12}$/.test(rows[i + 1] ?? '') ? rows[i + 1] : undefined);
    // A trusted row must carry an item code (RB1718), a barcode, or at
    // least 3 money values (a full distributor money row). Without any
    // anchor the numbers are unanchored OCR noise — the junk line in the
    // user's screenshot ("oo HE A Tamme . Ti Sa an LL", qty 8 @ $58.25,
    // only 2 money values) passed every numeric guard and still was not a
    // real invoice line.
    const hasCode = !!codeMatch;
    if (!hasCode && !barcode && moneys.length < 3) continue;
    lines.push({
      name: desc,
      barcode,
      qty,
      unitCostCents,
    });
  }
  // De-dupe by barcode, keeping the first occurrence.
  const seen = new Set<string>();
  return lines.filter((l) => {
    if (!l.barcode) return true;
    if (seen.has(l.barcode)) return false;
    seen.add(l.barcode);
    return true;
  });
}

const MONEY_RE = /-?\$?\d{1,3}(?:,\d{3})+\.\d{2}|-?\$?\d+\.\d{2}/g; function normalizeMoneyText(s:string){const f=(t:string)=>t.replace(/\b(\d{1,3})\.(\d{3})\.(\d{2})\b/g,(m,a,b,c)=>a+','+b+'.'+c);return f(f(String(s??'')));}

// Vision/AI candidates can carry a comma-truncated amountCents (e.g. label
// "TOTAL 1157.79" with amountCents 779). Reparse full money in the label and
// restore the untruncated value when it ends with the stored one.
export function normalizeCandidateTotals<T extends {label:string;amountCents:number}>(candidates:T[]):T[]{
 const _seen=new Set<string>();return candidates.map((c:any)=>{
  const printed=normalizeMoneyText([c.label,c.name,c.text,c.raw,c.amount,c.value].filter((v:any)=>v!=null).map(String).join(' '));
  const amounts=[...printed.matchAll(/-?\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}/g)].map(m=>moneyToCents(m[0]));
  const stored=Math.round(Number(c.amountCents)||0);
  const full=amounts.filter(a=>a>stored && String(a).endsWith(String(stored))).sort((a,b)=>a-b)[0];
  const only=amounts.length===1?amounts[0]:0;
  const amountCents=full||(stored===0?only:stored);
  return {...c,amountCents};
 }).filter((c:any)=>{const key=String(c.kind||'')+'|'+c.amountCents;if(_seen.has(key))return false;_seen.add(key);return true;});
}
const BARCODE_RE = /\b(\d{12,14})\b/;
const SKIP_LINE_RE =
  /^(sub\s*-?\s*total|grand\s+total|total(\s+due)?|balance(\s+due)?|amount\s+due|sales\s+tax|tax|surcharge|fuel\s+(charge|surcharge)|service\s+charge|delivery\s+(fee|charge)|change|cash|visa|master\s?card|amex|debit|credit|tender|payment|#?\s*items?\s+sold|items?\s+sold|thank\s+you|store\s*#|register|operator|cashier|page\s+\d|description\b|item\b.*\b(qty|quantity|cost|price|total)\b|upc\b.*\b(expected|received)\b|final\s+exception|exception\s+report)/i;

function moneyToCents(token: string): number {
  const neg = token.trim().startsWith('-');
  const n = Number(token.replace(/[$,\-]/g, ''));
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) * (neg ? -1 : 1);
}

function cleanDescText(raw: string): string {
  return raw
    .replace(/[|_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-:#*]+/, '')
    .replace(/[\s\-:#*]+$/, '')
    .trim();
}

function plausibleDescription(desc: string): boolean {
  if (desc.length < 3) return false;
  const letters = (desc.match(/[A-Za-z]/g) ?? []).length;
  if (letters < 3) return false;
  if (SKIP_LINE_RE.test(desc)) return false;
  // Reject symbol soup from sideways/gibberish OCR.
  const alnum = (desc.match(/[A-Za-z0-9]/g) ?? []).length;
  if (alnum / Math.max(desc.length, 1) < 0.55) return false;
  return true;
}

export function dedupeInvoiceLines(lines: InvoiceLineInput[]): InvoiceLineInput[] {
  const seen = new Set<string>();
  const out: InvoiceLineInput[] = [];
  for (const line of lines) {
    const descKey = line.name.toUpperCase().replace(/^\s*RAW[- ]+/, ' ').replace(/[^A-Z0-9]+/g, ' ').trim();
    const key = line.barcode
      ? `b:${line.barcode}:${line.qty}:${line.unitCostCents}`
      : `d:${descKey}:${line.qty}:${line.unitCostCents}`;
    // OCR (notably cloud receipt reads) duplicates whole rows verbatim.
    // Exact duplicates collapse to one reviewable line; qty stays editable.
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out;
}

interface RowContext { exceptionMode: boolean }

function parseRow(rawLine: string, ctx: RowContext): InvoiceLineInput | null {
  const line = rawLine.replace(/\s+/g, ' ').trim();
  if (SKIP_LINE_RE.test(line)) return null;
  if (SUMMARY_NAME_RE.test(line) || SAVINGS_SUMMARY_RE.test(line)) return null;
  if (ctx.exceptionMode) { const ex = parseExceptionRow(line); if (ex) return ex; if (HEADER_GARBAGE_RE.test(line)) return null; }
  const barcode = line.match(BARCODE_RE)?.[1];
  const moneyMatches = [...line.matchAll(MONEY_RE)];
  const moneys = moneyMatches.map((m) => moneyToCents(m[0]));

  if (moneys.length === 0) {
    // Exception sheet: UPC description Expected NetReceived [Variance]
    // (no prices). Net received is what actually arrived, so it is qty.
    const withoutBarcode = barcode ? line.replace(barcode, ' ') : line;
    const trailing = withoutBarcode.match(/^(.*?)[\s]+(-?\d+(?:\.\d+)?(?:[\s]+-?\d+(?:\.\d+)?)*)$/);
    if (trailing && (barcode || ctx.exceptionMode)) {
      const desc = cleanDescText(trailing[1]);
      const nums = trailing[2].trim().split(/\s+/).map(Number).filter((n) => Number.isFinite(n));
      if (plausibleDescription(desc) && nums.length >= 1) {
        let qty = nums[nums.length - 1];
        if (nums.length >= 3) qty = nums[nums.length - 2]; // expected, received, variance
        if (qty > 0 && qty <= 100000) {
          return { barcode, name: desc, qty: Math.round(qty), unitCostCents: 0 };
        }
        if (qty === 0) return { barcode, name: desc, qty: 0, unitCostCents: 0 };
      }
    }
    return null;
  }

  const firstMoneyIdx = moneyMatches[0].index ?? line.length;
  let descPart = line.slice(0, firstMoneyIdx).trim();
  if (barcode) descPart = descPart.replace(barcode, ' ').trim();
  const dist = descPart.replace("$","").match(/^([0-9,]+\.[0-9]{2})-?$/ );
  let distQty = 0;
  if (dist && moneys.length >= 2 && /[A-Za-z]{3}/.test(dist[2])) { distQty = Number(dist[1]); descPart = dist[2]; }
  // Explicit quantity forms: "2 x ITEM", "ITEM x2", "2 @ 1.99", "ITEM 2 @"
  let qty = distQty || 1;
  let qtyExplicit = distQty > 0;
  const atMatch = descPart.match(/^(.*?)[\s]+(\d{1,4})\s*@\s*$/);
  const xTail = descPart.match(/^(.*?)[\s]+x\s*(\d{1,4})$/i);
  const xHead = descPart.match(/^(\d{1,4})\s*x[\s]+(.*)$/i);
  if (atMatch) { descPart = atMatch[1]; qty = Number(atMatch[2]); qtyExplicit = true; }
  else if (xTail) { descPart = xTail[1]; qty = Number(xTail[2]); qtyExplicit = true; }
  else if (xHead) { qty = Number(xHead[1]); descPart = xHead[2]; qtyExplicit = true; }

  if (!qtyExplicit && moneys.length >= 2) {
    // Table row: description qty cost [SRP] total. Trailing integer before
    // the first money value is qty. (Single-money receipt rows keep qty 1:
    // "BASIC BX 10 78.92" is a 10-pack at 78.92, not qty 10.)
    const tailQty = descPart.match(/^(.*?)[\s]+(\d{1,5})$/);
    if (tailQty && plausibleDescription(cleanDescText(tailQty[1]))) {
      descPart = tailQty[1];
      qty = Number(tailQty[2]);
      qtyExplicit = true;
    }
  }
  if (!qtyExplicit && barcode && moneys.length >= 2) {
    const tailQty = descPart.match(/^(.*?)[\s]+(\d{1,5})$/);
    if (tailQty) { descPart = tailQty[1]; qty = Number(tailQty[2]); }
  }

  descPart = descPart.replace(/^(sam'?s\s+club|7\s*-?\s*eleven|united\s+custom\s+distribution(\s+llc)?)\s+/i, '').replace(/^\d{1,2}[/-]\d{1,2}[/-](\d{2}|\d{4})\s+/, '');
  const description = cleanDescText(descPart);
  if (!plausibleDescription(description)) return null;
  if (!(qty > 0) || qty > 100000) qty = 1;

  let unitCostCents: number;
  if (moneys.length === 1) {
    unitCostCents = qtyExplicit && qty > 1 ? Math.round(moneys[0] / qty) : moneys[0];
    // "2 @ 1.99" first money is the unit price, not the line total.
    if (atMatch) unitCostCents = moneys[0];
  } else {
    const total = moneys[moneys.length - 1];
    const first = moneys[0];
    if (qty > 1 && Math.abs(first - total) <= 1) { qty = 1; unitCostCents = first; } else if (qty > 1 && Math.abs(first * qty - total) <= Math.max(2, total * 0.02)) {
      unitCostCents = first; // qty cost ... total reconciles
    } else if (qty > 1 && first >= total) {
      unitCostCents = Math.round(total / qty);
    } else {
      unitCostCents = first; // cost [SRP] total: first money is cost
    }
  }
  if (unitCostCents < 0 || unitCostCents > 500000) return null;
  return { barcode, name: description, qty: Math.round(qty), unitCostCents };
}

function mergeWrappedLines(lines: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i].trim();
    const next = (lines[i + 1] ?? '').trim();
    const curHasMoney = MONEY_RE.test(cur); MONEY_RE.lastIndex = 0;
    const nextStartsMoney = /^-?\$?\d[\d,]*\.\d{2}\b/.test(next) || /^\d{1,5}\s+-?\$?\d[\d,]*\.\d{2}\b/.test(next);
    if (cur && !curHasMoney && nextStartsMoney && /[A-Za-z]{3}/.test(cur) && !SKIP_LINE_RE.test(cur)) {
      out.push(`${cur} ${next}`);
      i++;
    } else if (cur) out.push(cur);
  }
  return out;
}

// Vision full text is column-collapsed: it emits one column block after
// another (all descriptions, then all prices; or UPCs, descriptions,
// quantities) instead of table rows. Row parsers then see description-
// only and numeric-only lines and drop almost everything (Sam 3 junk of
// 18, 7-Eleven exception items missing). Re-zip equal-order column
// blocks back into rows before parsing. Excess descriptions are header
// lines above the items (zip from the end); excess numerics are totals
// below them (zip from the start).
const HEADERISH_RE = /(custom distribution|united|exception report|invoice|receipt|store\s*#|register|cashier|operator|thank|sub\s*-?\s*total|grand total|total due|sales tax|amount due|balance|items sold|description|expected|received|variance|customer|vendor|supplier|route|salesman|terms|page \d|street|avenue|boulevard|suite|\d{5}(-\d{4})?|\(\d{3}\)|\d{3}[-.]\d{3}[-.]\d{4})/i;
function isDescOnly(l: string): boolean { return /[A-Za-z]{3}/.test(l) && !/(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}(?![A-Za-z])/.test(l) && !HEADERISH_RE.test(l) && !SKIP_LINE_RE.test(l) && !SUMMARY_NAME_RE.test(l); }
function isNumericOnly(l: string): boolean { const t = l.replace(/(cs|ea|pk|bx)/gi, ' ').replace(/[$,]/g, ' ').trim(); return /\d/.test(t) && /^[-\d\s.xX@]+$/.test(t); }
function isUpcOnly(l: string): boolean { return /^\d{10,14}$/.test(l.trim()); }
export function reassembleColumnBlocks(rows: string[]): string[] {
  const lines = rows.map((r) => r.trim()).filter(Boolean);
  const out: string[] = [];
  const run = (from: number, pred: (l: string) => boolean) => { let j = from; while (j < lines.length && pred(lines[j])) j++; return j; };
  let i = 0;
  while (i < lines.length) {
    if (isUpcOnly(lines[i])) {
      const j = run(i, isUpcOnly); const k = run(j, isDescOnly); const m = run(k, (l) => isNumericOnly(l) && !isUpcOnly(l));
      if (j - i >= 2 && k - j >= 2 && m - k >= 1) { const n = Math.min(j - i, k - j, m - k); for (let x = 0; x < n; x++) out.push(lines[j - n + x] + ' ' + lines[k - n + x] + ' ' + lines[k + x]); i = k + n; continue; }
    }
    if (isDescOnly(lines[i])) {
      const j = run(i, isDescOnly);
      const ku = run(j, isUpcOnly); const mu = run(ku, (l) => isNumericOnly(l) && !isUpcOnly(l));
      if (j - i >= 2 && ku - j >= 2 && mu - ku >= 1) { const n = Math.min(j - i, ku - j, mu - ku); for (let x = 0; x < n; x++) out.push(lines[ku - n + x] + ' ' + lines[j - n + x] + ' ' + lines[ku + x]); i = ku + n; continue; }
      const k = run(j, isNumericOnly);
      if (j - i >= 2 && k - j >= 2) { const n = Math.min(j - i, k - j); for (let x = 0; x < n; x++) out.push(lines[j - n + x] + ' ' + lines[j + x]); i = j + n; continue; }
    }
    out.push(lines[i]); i++;
  }
  return out;
}

function parseGenericRows(rowsIn: string[]): InvoiceLineInput[] {
  const rows = reassembleColumnBlocks(rowsIn);
  const joined = rows.join('\n');
  const ctx = { exceptionMode: /exception|net\s+received/i.test(joined) };
  const lines: InvoiceLineInput[] = [];
  for (const row of mergeWrappedLines(rows)) {
    const onlyBarcode = row.trim().match(/^\d{12,14}$/)?.[0];
    if (onlyBarcode && lines.length && !lines[lines.length - 1].barcode) { lines[lines.length - 1].barcode = onlyBarcode; continue; }
    const parsed = parseRow(row, ctx);
    if (parsed) lines.push(parsed);
  }
  return cleanInvoiceLines(lines);
}

const KNOWN_SUPPLIERS: Array<[RegExp, string]> = [
  [/\bunited\b/i, 'United'], [/\bsam'?s\s+club\b/i, "Sam's Club"], [/7\s*-?\s*eleven/i, '7-Eleven'],
  [/united\s+custom\s+distribution/i, 'United Custom Distribution'],
  [/sam'?s\s+club|\bsam'?s\b/i, "Sam's Club"],
  [/7\s*-?\s*eleven/i, '7-ELEVEN'],
  [/\bcostco\b/i, 'Costco'],
  [/\bwalmart\b/i, 'Walmart'],
  [/\bsysco\b/i, 'Sysco'],
  [/\bus\s*foods\b/i, 'US Foods'],
  [/core\s*-?\s*mark/i, 'Core-Mark'],
  [/\bmclane\b/i, 'McLane'],
  [/\bpepsico\b|\bpepsi\b/i, 'Pepsi'],
  [/coca\s*-?\s*cola/i, 'Coca-Cola'],
];

function extractSupplier(text: string, lines: string[]): string {
  // Column-collapsed headers interleave address/label columns between
  // the supplier words, so also match on letters-only compact text.
  const compact = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (/\bUNITED\b/i.test(text) && /\bCUSTOM\b/i.test(text) && /\bDISTRIBUTION\b/i.test(text)) return 'United Custom Distribution';
  if (compact.includes('SAMSCLUB') || compact.includes('SAMCLUB')) return "Sam's Club";
  if (compact.includes('7ELEVEN')) return '7-ELEVEN';
  for (const [re, name] of KNOWN_SUPPLIERS) if (re.test(text)) return name;
  for (const line of lines.slice(0, 20)) {
    if (/(distribution|wholesale|beverage|company|inc\.?|llc|corp\.?|club|store|market|supply|foods?)/i.test(line)
      && /[A-Za-z]{3}/.test(line) && line.length <= 90 && !/invoice|date|total|exception/i.test(line)) {
      return cleanDescText(line.replace(/\b\d{3,}.*$/, '')) || 'Unknown supplier';
    }
  }
  for (const line of lines.slice(0, 8)) {
    const c = cleanDescText(line);
    if (c.length >= 3 && c.length <= 60 && /[A-Za-z]{3}/.test(c)
      && !/invoice|receipt|exception|date|total|page|store\s*#/i.test(c)
      && !/^\d/.test(c)) return c;
  }
  return 'Unknown supplier';
}

function extractInvoiceNumber(text: string): string | undefined {
  const patterns = [
    /(?:invoice|inv|document|order|receipt|transaction|ticket)\s*(?:no\.?|number|#)?\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9-]{2,})/i,
    /(?:invoice|inv)\s*#\s*([A-Za-z0-9][A-Za-z0-9-]{2,})/i,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(new RegExp(re.source, 'gi'))) {
      const v = plausibleInvoiceNumber(m[1]);
      if (v) return v;
    }
  }
  // Column-collapsed header: label column first, values column later,
  // so scan a window after the label for the first plausible number.
  const label = text.search(/invoice\s*(no\.?|number|#)?\s*[:#]/i);
  if (label >= 0) for (const tok of text.slice(label, label + 200).split(/[\s,;]+/)) { if (tok.includes('/')) continue; const v = plausibleInvoiceNumber(tok); if (v && (v.match(/\d/g) ?? []).length >= 5) return v; }
  return undefined;
}

function extractDate(text: string): string | undefined {
  const tolerant = extractInvoiceDate(text);
  if (tolerant) return tolerant;
  const iso = text.match(/\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const slash = text.match(/\b(0?[1-9]|1[0-2])[/-](0?[1-9]|[12]\d|3[01])[/-](\d{2}|20\d{2})\b/);
  if (slash) {
    const y = slash[3].length === 2 ? `20${slash[3]}` : slash[3];
    return `${y}-${slash[1].padStart(2, '0')}-${slash[2].padStart(2, '0')}`;
  }
  const months: Record<string, string> = { jan:'01',feb:'02',mar:'03',apr:'04',may:'05',jun:'06',jul:'07',aug:'08',sep:'09',oct:'10',nov:'11',dec:'12' };
  const named = text.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2}),?\s+(20\d{2})\b/i);
  if (named) return `${named[3]}-${months[named[1].slice(0,3).toLowerCase()]}-${named[2].padStart(2,'0')}`;
  return undefined;
}

export interface InvoiceHeader {
  supplier: string;
  invoiceNumber: string;
  invoiceDate?: string;
  subtotalCents?: number;
  taxCents?: number;
  surchargeCents?: number;
  savingsCents?: number;
  totalCents?: number;
  expectedTotalCents?: number;
  grandTotalCents?: number;
  candidateTotals?: Array<{label:string;amountCents:number;kind:string}>;
}

export function extractInvoiceHeader(text: string): InvoiceHeader {
  const raw = normalizeMoneyText(normalizeRotatedOcrText(text ?? ''));
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const labelSplit = /(?<!\b(?:grand|invoice|order|net))\s+(?=(?:total\s+(?:savings|svgs?)|instant\s+savings|you\s+saved|sub\s*-?\s*total|grand\s+total|balance\s+due|amount\s+due|total\s+due|fuel\s+surcharge|surcharge|delivery|freight|savings|total|tax|visa|mastercard|amex|discover|tender|payment)\b[^0-9$]*-?\$?\d)/gi;
  lines.splice(0, lines.length, ...lines.flatMap((l) => l.split(labelSplit).map((x) => x.trim()).filter(Boolean)));
  let subtotalCents: number | undefined;
  let taxCents: number | undefined;
  let surchargeCents: number | undefined;
  let totalCandidates: number[] = []; const subtotalCandidates: number[] = []; const grandCandidates: number[] = []; const candidateTotals: Array<{label:string;amountCents:number;kind:string}> = [];
  const paymentCandidates: number[] = [];
  let savingsSummaryCents: number | undefined;
  let instantSavingsCents = 0; const _savSeen=new Set<string>();
  const headerLines: string[] = []; for (let li=0; li<lines.length; li++) { const cur=lines[li]; const nxt=lines[li+1]||''; const labelOnly=/\b(grand\s+total|invoice\s+total|order\s+total|net\s+total|total\s+due|balance\s+due|amount\s+due|total\s+amount|amount\s+payable|please\s+pay|pay\s+this\s+amount|fuel\s+surcharge|surcharge)\b[^0-9$]*$/i.test(cur.trim()) && !/[0-9]+\.[0-9]{2}/.test(cur); const nm=nxt.trim().match(/^-?\$?\s*[0-9][0-9,]*\.[0-9]{2}$/); headerLines.push(labelOnly&&nm ? cur.trim()+' '+nm[0] : cur); } for (const line of headerLines) {
    const moneys = [...line.matchAll(MONEY_RE)].map((m) => moneyToCents(m[0]));
    if (!moneys.length) continue;
    const amount = moneys[moneys.length - 1];
    if (/(total\s+(?:savings|svgs?|saved)|you\s+(?:saved|save)|savings\s+total|instant\s+savings\s+total|inst\.?\s*sv\w*\s+total|total\s+discount|discount\s+total)/i.test(line)) savingsSummaryCents = Math.abs(amount);
    else if (/\b(inst\.?\s*sv\w*|instant\s+savings?|savings?|discount|promo|coupon)\b/i.test(line)) {const _sk=line.toLowerCase().replace(/[^a-z0-9]+/g,' ')+'|'+Math.abs(amount);if(!_savSeen.has(_sk)){_savSeen.add(_sk);instantSavingsCents+=Math.abs(amount);}}
    else if (/\b(visacard|visa|mastercard|amex|discover|tender|payment)\b/i.test(line) && amount > 0) paymentCandidates.push(amount);
    else if (/sub\s*-?\s*total/i.test(line)) { subtotalCandidates.push(amount); candidateTotals.push({label:line.trim().slice(0,80),amountCents:amount,kind:'total'}); subtotalCents = amount; }
    else if (/surcharge|fuel\s+(charge|surcharge)|service\s+charge/i.test(line)) surchargeCents = amount, candidateTotals.push({label:line.trim().slice(0,80),amountCents:amount,kind:'surcharge'});
    else if (/\b(sales\s+)?tax\b/i.test(line) && !/taxable/i.test(line)) taxCents = amount, candidateTotals.push({label:line.trim().slice(0,80),amountCents:amount,kind:'tax'});
    else if (/(grand\s*total|invoice\s*total|order\s*total|net\s*total|total\s*due|balance\s*due|amount\s*due|total\b|total\b)/i.test(line)) { if(!/category|department|section|group/i.test(line)||/grand/i.test(line)){ const totalAmount = amount; totalCandidates.push(totalAmount); if (/(grand|invoice|order|net)\s*total|total\s*due|amount\s*due|balance\s*due/i.test(line)) grandCandidates.push(totalAmount); if (moneys.length >= 3 && moneys[moneys.length - 1] === totalAmount && Math.abs(moneys.slice(0, -1).reduce((a, b) => a + b, 0) - totalAmount) <= 2 && moneys[0] > 0) { grandCandidates.push(totalAmount); } candidateTotals.push({label:line.trim().slice(0,80),amountCents:totalAmount,kind:'grand'}); } }
  }
  let totalCents: number | undefined;
  let grandTotalCents = grandCandidates.some((c) => c > 0) ? [...grandCandidates].reverse().find((c) => c > 0) : undefined; totalCandidates = totalCandidates.filter((c) => c > 0);
  const knownSavings = savingsSummaryCents ?? instantSavingsCents ?? 0;
  if (grandTotalCents) {
    const netDue = grandTotalCents - (taxCents ?? 0) - (surchargeCents ?? 0);
    const match = subtotalCandidates.find((c) => Math.abs(c - netDue) <= 2 || Math.abs(c - (netDue + knownSavings)) <= 2);
    subtotalCents = match ?? (subtotalCandidates.length && Math.max(...subtotalCandidates) > netDue ? Math.max(...subtotalCandidates) : netDue + knownSavings);
  } else if (subtotalCandidates.length) {
    subtotalCents = Math.max(...subtotalCandidates);
  }
  let savingsCents = savingsSummaryCents ?? (instantSavingsCents || undefined);
  if (!savingsCents) { for (let i=0;i<lines.length;i++) { if (!/savings/i.test(lines[i]) || !/total|summary/i.test(lines[i])) continue;
  for (const j of [i+1,i-1]) { const t=(lines[j]||"").trim();
  if(/total|subtotal|amount due|balance/i.test(t)) continue; const amt=parseFloat(t.replace(/[^0-9.]/g,""));
  if (amt>0 && amt<10000) { savingsCents=Math.round(amt*100);
  break;
  } } if (savingsCents) break;
  } } if (!savingsCents && subtotalCents && /instant|savings|saved|svgs?|inst.\s*sv|discount|promo|coupon/i.test(raw)) { const gross=subtotalCents+(taxCents??0)+(surchargeCents??0);
  const below=[...totalCandidates,...paymentCandidates].filter((c)=>c<gross-2 && c>gross*0.7);
  if (below.length) savingsCents=gross-Math.max(...below);
  }
  if (totalCandidates.length) {
    const grossExpected = (subtotalCents ?? 0) + (taxCents ?? 0) + (surchargeCents ?? 0);
    const netExpected = grossExpected - (savingsCents ?? 0);
    const savingsAlreadyInTotal = !!savingsCents && totalCandidates.some((c) => Math.abs(c - grossExpected) <= 2) && !totalCandidates.some((c) => Math.abs(c - netExpected) <= 2 && Math.abs(c - grossExpected) > 2);
    const expected = grandTotalCents ?? (savingsAlreadyInTotal ? grossExpected : netExpected);
    // OCR misreads totals (e.g. 1,187.79 / 1,167.79 for 1,157.79) and
    // duplicates total rows: prefer a candidate that reconciles with
    // subtotal+tax+surcharge, then the most frequent, then the last.
    totalCents = expected > 0
      ? (totalCandidates.find((c) => Math.abs(c - expected) <= 2) ?? totalCandidates.find((c) => paymentCandidates.includes(c)) ?? (savingsCents ? [...totalCandidates].sort((a, b) => Math.abs(a - expected) - Math.abs(b - expected))[0] : undefined))
      : undefined;
    if (totalCents === undefined) {
      const counts = new Map<number, number>();
      for (const c of totalCandidates) counts.set(c, (counts.get(c) ?? 0) + 1);
      totalCents = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const lastC=totalCandidates[totalCandidates.length-1];if(counts.get(totalCents)===1||lastC>totalCents)totalCents=lastC;
    }
  } else if (subtotalCents !== undefined) {
    totalCents = subtotalCents - (savingsCents ?? 0) + (taxCents ?? 0) + (surchargeCents ?? 0);
  }
  { const grandCand = grandTotalCents ?? candidateTotals.find((c) => c.kind === 'grand')?.amountCents; if (grandCand !== undefined && subtotalCents !== undefined && grandCand === subtotalCents && ((surchargeCents ?? 0) > 0 || (taxCents ?? 0) > 0)) { const correctedGrand = subtotalCents + (taxCents ?? 0) + (surchargeCents ?? 0) - (savingsCents === surchargeCents ? 0 : (savingsCents ?? 0)); if (savingsCents === surchargeCents) savingsCents = undefined; if (correctedGrand > grandCand) { for (const c of candidateTotals) if (c.kind === 'grand' && c.amountCents === grandCand) c.amountCents = correctedGrand; grandTotalCents = correctedGrand; } } }
  if (grandTotalCents) totalCents = grandTotalCents;
  if (savingsCents && subtotalCents !== undefined && totalCents !== undefined) { const netTotal = subtotalCents + (taxCents ?? 0) + (surchargeCents ?? 0) - savingsCents; if (netTotal > 0 && Math.abs(totalCents - netTotal) > 2 && Math.abs(totalCents - netTotal) <= 25) { for (const c of candidateTotals) if ((c.kind === 'total' || c.kind === 'grand') && Math.abs(c.amountCents - totalCents) <= 2) c.amountCents = netTotal; totalCents = netTotal; } }
  if (!savingsCents && subtotalCents !== undefined && totalCents !== undefined) { const diff = subtotalCents + (taxCents ?? 0) + (surchargeCents ?? 0) - totalCents; if (diff > 0 && diff <= subtotalCents * 0.4 ) savingsCents = diff; }
  return {
    supplier: extractSupplier(raw, lines),
    invoiceNumber: extractInvoiceNumber(raw) ?? '',
    invoiceDate: extractDate(raw),
    subtotalCents, taxCents, surchargeCents, savingsCents, totalCents,
    expectedTotalCents: totalCents, grandTotalCents, candidateTotals: normalizeCandidateTotals(candidateTotals),
  };
}

/** 0..1 heuristic: sideways photos OCR as consonant/symbol soup. */
export function ocrQualityScore(text: string): number {
  const tokens = (text ?? '').split(/\s+/).filter(Boolean);
  if (tokens.length < 5) return 0;
  let good = 0;
  for (const t of tokens) {
    if (/^\$?\d[\d,]*\.\d{2}$/.test(t) || /^\d{6,14}$/.test(t)) { good++; continue; }
    const letters = t.replace(/[^A-Za-z]/g, '');
    const vowels=(letters.match(/[aeiouAEIOU]/g)??[]).length; if (letters.length >= 3 && vowels/letters.length >= 0.25 && vowels/letters.length <= 0.65) good++;
    else if (/^(total|tax|qty|upc|invoice|receipt|expected|received)$/i.test(t)) good++;
  }
  return good / tokens.length;
}

export function shouldRetryRotatedOcr(text: string, parsedLineCount: number): boolean {
  if (parsedLineCount === 0) return true;
  return ocrQualityScore(text) < 0.35;
}


function validGtin(code: string): boolean {
  return /^(?:\d{12,14})$/.test(code) && !/^0+$/.test(code) &&
    [...code].reverse().reduce((s, d, j) => s + Number(d) * (j % 2 ? 3 : 1), 0) % 10 === 0;
}

// A CS line identifies a case, not necessarily its consumer UPC.
function caseRows(rows: string[]): InvoiceLineInput[] | null {
  if (rows.filter(r => /\b\d{11,14}\b.*?\b[il]?cs\b/i.test(r)).length < 2) return null;
  const result: InvoiceLineInput[] = [];
  for (const row of rows) {
    const m = row.replace(/[|()[\]$~]/g, ' ').replace(/\.\s+/g, '.').trim()
      .match(/^(.+?)\s+(\d{11,14})\s+(\d{1,3})\s+[il]?cs\s+(\d+\.?\d{2})\s+(\d+\.\d{2})$/i);
    if (!m || !/[a-z]{3}/i.test(m[1])) continue;
    const barcode = m[2].padStart(12, '0');
    const qty = Number(m[3]);
    const unitCostCents = Number(m[4].replace('.', ''));
    if (!validGtin(barcode) || !qty || !unitCostCents || qty * unitCostCents !== moneyToCents(m[5])) continue;
    result.push({name: m[1].trim() + ' (case)', barcode, qty, unitCostCents});
  }
  return result;
}

// Two-line beverage tickets print a consumer UPC above wholesale, cases,
// units, net/case and extension. OCR frequently joins units with net.
export function beverageRows(rows: string[]): InvoiceLineInput[] | null {
  const text = rows.join('\n');
  if (!/cases\s+units/i.test(text) || !/\d-\d{5}-\d{5}-/.test(text)) return caseRows(rows);
  rows = rows.map(r => r.trim()).filter(Boolean);
  const result: InvoiceLineInput[] = [];
  for (let i = 0; i + 1 < rows.length; i++) {
    const item = rows[i].match(/^(.*?)\b(\d-\d{5}-\d{5}-\s*\d)\b/);
    if (!item) continue;
    const barcode = item[2].replace(/\D/g, '');
    if (!validGtin(barcode)) continue;
    const name = item[1].split(/(?:\||\bINVOICE\b|\bc\/o\b|\bNW\b|\bDETAIL\b|\d{3,}\b|,\s*)/i)
      .pop()!.replace(/^.*(?:[#!]\s*\S+ |& )/, '').replace(/^[^a-z]+/i, '').trim();
    if (!/[a-z]{2}/i.test(name)) continue;
    const price = rows[i + 1].match(/\b\d{1,3}\.?\d{2}[\s/]+(\d{1,3})\s+["“]?\s*(?:(\d{1,3})\s+)?(\d{1,6}\.?\d{2})\s+(\d{1,5}\.?\d{2})\s*[)|]*$/);
    if (!price) continue;
    const cases = Number(price[1]);
    const total = Number(price[4].replace('.', ''));
    if (!cases || !total || total % cases) continue;
    // Split the merged digits only if the printed extension proves the net.
    const digits = price[3].replace('.', '');
    const net = String(total / cases);
    // Never move digits across an explicit column boundary.
    if (price[2] ? Number(digits) !== total / cases : !digits.endsWith(net)) continue;
    const units = Number(price[2] ?? digits.slice(0, -net.length));
    if (units < cases || units > 999 || units % cases || total < units) continue;
    result.push({ name, barcode, qty: units, unitCostCents: Math.round(total / units) });
  }
  return result;
}

function aggregatePhoneLines(lines:any[]){const out:any[]=[];for(const l of lines||[]){const prev=out[out.length-1];if(prev&&prev.name===l.name&&(prev.barcode||0)===(l.barcode||0)&&Number(prev.unitCostCents||0)===Number(l.unitCostCents||0)&&Number(prev.qty)>0&&Number(l.qty)>0){prev.qty=Number(prev.qty)+Number(l.qty);if(prev.totalCents!=null||l.totalCents!=null)prev.totalCents=Number(prev.totalCents||0)+Number(l.totalCents||0);}else out.push({...l});}return out;}function stripPhoneLineTotals(lines:any[]){return (lines||[]).map((l:any)=>{const{totalCents,...rest}=l;return rest;});}
export function parseOcrRows(rows: string[]): InvoiceLineInput[] { 

  if (/Haul\s*Total/i.test(rows.join(' ')) && /\bTON\b/.test(rows.join(' '))) return [];
  const beverage = beverageRows(rows);
  if (beverage) return beverage;
  if (/whole foods market/i.test(rows.join('\n'))) {
    const items = new Map<string, InvoiceLineInput>();
    for (const row of rows) {
      const m = row.trim().match(/^[*x]\s+(.+?)\s+(?:NP\s+)?\$?((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\s+F\b/i);
      if (!m || !/[a-z]{3}/i.test(m[1])) continue;
      const key = m[1].toUpperCase() + ':' + m[2];
      const item = items.get(key);
      if (item) item.qty++;
      else items.set(key, {name: m[1], qty: 1, unitCostCents: moneyToCents(m[2])});
    }
    if (items.size) return [...items.values()];
  }
  const original = parseOcrRowsOriginal(rows);
  const generic = parseGenericRows(rows);
  const joined = rows.join('\n');
  const receiptOrException = /exception|net\s+received|items\s+sold|sam'?s|7\s*-?\s*eleven/i.test(joined);
  const hdr = extractInvoiceHeader(joined); const target = hdr.totalCents ?? hdr.subtotalCents; if (receiptOrException) return stripPhoneLineTotals(chooseBestLineSet([original, generic].map((c)=>cleanInvoiceLines(c,{invoiceTotalCents:target})), target));
  if (original.length === 0) return generic.length >= 2 || generic.some((g) => g.barcode) ? generic : [];
  // Distributor invoice: keep original units/barcodes, add generic rows the
  // original missed only when they carry a barcode or a table qty+cost+total
  // shape and are not already represented.
  for (const g of generic) { if (!g.barcode) continue; const o = original.find((x) => !x.barcode && x.name.split(' ').slice(0,2).join(' ').toUpperCase() === g.name.split(' ').slice(0,2).join(' ').toUpperCase()); if (o) o.barcode = g.barcode; }
  const extra = generic.filter((g) => !original.some((o) => (g.barcode && o.barcode === g.barcode) || o.name.toUpperCase() === g.name.toUpperCase() || o.name.split(' ').slice(0, 2).join(' ').toUpperCase() === g.name.split(' ').slice(0, 2).join(' ').toUpperCase() || isDuplicate(o, g)));
  const supplemented = cleanInvoiceLines([...original, ...extra.filter((g) => g.barcode || /united.custom.distribution/i.test(joined))], /united.custom.distribution/i.test(joined)); return stripPhoneLineTotals(chooseBestLineSet([original, generic, supplemented].map((c)=>cleanInvoiceLines(c,{invoiceTotalCents:target})), target));
}

// Rows rebuilt from word positions and raw column-collapsed text fail in
// different ways; score both line sets and keep the better one instead
// of trusting rows blindly (raw text was previously header-only).
export function lineSetScore(lines: InvoiceLineInput[], totalCents?: number): number {
  if (lines.length === 0) return -999;
  let s = new Set(lines.map((l) => l.barcode || l.name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim())).size; let s2=Math.min(s,60)*12-Math.max(0,lines.length-60)*10-lines.filter((l)=>/[A-Za-z][0-9]$/.test(String(l.name||'').trim())).length*30; s=s2; const seen = new Set<string>();
  for (const l of lines) {
    if (l.unitCostCents !== 0) s += 2;
    if (l.barcode) s += 2;
    if (l.name.length > 70 || l.name.split(' ').length > 12) s -= 15;
    if (l.qty > 999) s -= 5;
    const k = l.name.toUpperCase(); if (seen.has(k)) s -= 60; seen.add(k); if (/7.eleven|sam.s club|united custom|thank you|cashier|register|store #|welcome|receipt|exception report|out of stock|not in stock|unavailable|customer copy|grand total|subtotal|total cases|total due|balance due/i.test(l.name)) s -= 200; if (/^(item|description|qty|quantity|price|amount|total|subtotal|tax|savings|discount|balance|payment|cash|change|visa|debit|credit)$/i.test(l.name.trim())) s -= 80;
  }
  for (let i=0;i<lines.length;i++) for (let j=i+1;j<lines.length;j++) { const a=lines[i],b=lines[j]; const ea=a.qty*a.unitCostCents,eb=b.qty*b.unitCostCents; const ta=new Set(a.name.toUpperCase().split(/[^A-Z0-9]+/).filter((t)=>t.length>=3)); const shared=b.name.toUpperCase().split(/[^A-Z0-9]+/).filter((t)=>t.length>=3&&ta.has(t)).length; if (ea>0 && Math.abs(ea-eb)<=2 && shared>=1) s-=70; } if (totalCents && totalCents > 0) { const sum = lines.reduce((a, l) => a + l.qty * l.unitCostCents, 0); s += Math.abs(sum - totalCents) <= Math.max(200, totalCents * 0.02) ? 120 : -Math.min(600, (Math.abs(sum - totalCents) / totalCents) * 400); }
  return s;
}
export function chooseBestLineSet(candidates: InvoiceLineInput[][], totalCents?: number): InvoiceLineInput[] {
  const cleaned=candidates.map((c)=>cleanInvoiceLines(c)); const pref=cleaned[0]??[]; const cap=pref.length>=5?Math.max(pref.length*4,pref.length+60):Infinity; const pool=cleaned.filter((c,i)=>i===0||c.length<=cap); return pool.reduce((best,c)=>(lineSetScore(c,totalCents)>lineSetScore(best,totalCents)?c:best),pool[0]??[]);
}
export function parseVisionInvoice(text: string, rows: string[]): ExtractedInvoice { text=normalizeMoneyText(text); rows=(rows||[]).map((r)=>normalizeMoneyText(r));
  const header = extractInvoiceHeader(text);
  const rawLines = text.split('\n').map((x) => x.trim()).filter(Boolean);
  const isException = /exception|net received/i.test(text) || (/delivered/i.test(text) && /returned/i.test(text));
  const exceptionLines = isException ? [...rows, ...rawLines].map((r) => { const l = parseExceptionRow(r); return l && l.qty >= 0 && !/^(final|exception|upc|description|grand total|subtotal|total|balance|amount due)/i.test(l.name) ? l : null; }).filter((l): l is InvoiceLineInput => Boolean(l)) : [];
  const rawBest = chooseBestLineSet([parseOcrRows(rows), parseOcrRows(rawLines), simpleReceiptLines(text), exceptionLines], header.totalCents); const excNames = new Set(exceptionLines.map((l:any)=>l.name.toLowerCase().replace(/[^a-z0-9]/g,''))); const bestLines = isException && exceptionLines.length ? rawBest.filter((l:any)=>excNames.has(l.name.toLowerCase().replace(/[^a-z0-9]/g,''))) : rawBest; const lines = isException ? dedupeVisionLines([...exceptionLines, ...bestLines]) : bestLines;
  return { ...header, lines: cleanInvoiceLines(lines, { invoiceTotalCents: header.totalCents }) };
}

function parseOcrTextInner(text: string): ExtractedInvoice {
  const { supplier, invoiceNumber } = extractInvoiceHeader(text);
  const rawLines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\$/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const SKIP = /^(totals?|discount|invoice|deposit|tax|total due|units picked|number of sku|cases delivered|units delivered|id\s+qty|route:|load sheet|salesman:|cust#|terms:|po#|for billing|your signature|printed signature)/i;

  // Tesseract often splits one table row across two text lines
  // ("RB1718 2 48 RED BULL 8.4OZ LS" / "45.99 2.40 8.00 0.00 80.78"), so
  // accumulate lines into a buffer and flush it as one logical row when a
  // money value appears. Headers and bare barcodes flush on their own.
  const logical: string[] = [];
  let buf = '';
  const flush = () => {
    if (buf.trim()) logical.push(buf.trim());
    buf = '';
  };
  for (const line of rawLines) {
    if (/^\d{12}$/.test(line)) {
      flush();
      logical.push(line);
      continue;
    }
    if (/\bnet\s*\d/i.test(line) || /\b[0-9OIl]{10,14}\b/.test(line)) { flush(); logical.push(line); continue; }
    if (SKIP.test(line) || /invoice/i.test(line) || /distribution|company/i.test(line)) {
      flush();
      logical.push(line);
      continue;
    }
    buf = buf ? `${buf} ${line}` : line;
    if (/\b\d{12,14}\b/.test(line) && !/(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}/.test(line)) flush();
    // A decimal size ("8.40Z") is not money — without the guard the
    // description line flushes early and its money line parses alone.
    if (/(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}(?![A-Za-z])/.test(line)) flush();
  }
  flush();

  const lines = /whole foods market/i.test(text) ? parseOcrRows(rawLines)
    : (beverageRows(rawLines)?.length ? beverageRows(rawLines)! : parseOcrRows(logical));

  if (lines.length === 0) {
    throw new Error(
      'No invoice lines could be read from this photo. Try a closer, well-lit shot of the full invoice, or enter the lines manually.',
    );
  }
  const header = extractInvoiceHeader(text);
  return { ...header, lines: cleanInvoiceLines(lines, { invoiceTotalCents: header.totalCents }) };
}

export interface Reconciliation {
  expectedTotalCents: number | null;
  linesTotalCents: number;
  expectedUnits: number | null;
  linesUnits: number;
  matches: boolean;
}

/**
 * Cross-check parsed lines against the totals printed on the invoice
 * itself (INVOICE $399.44, Units Delivered 192). A draft whose lines do
 * not add up to the printed totals was misread — the user must see that
 * before confirming anything, not after posting it to the ledger.
 */
export function reconcileInvoice(
  text: string,
  lines: InvoiceLineInput[],
): Reconciliation {
  const totalMatch = text.match(/invoice:?\s+\$?\s*([\d,]+\.\d{2})/i);
  const expectedTotalCents = totalMatch
    ? Math.round(Number(totalMatch[1].replace(/,/g, '')) * 100)
    : null;
  const unitsMatch = text.match(/units delivered\s+(\d+)/i);
  const expectedUnits = unitsMatch ? Number(unitsMatch[1]) : null;
  const linesTotalCents = lines.reduce((s, l) => s + l.qty * l.unitCostCents, 0);
  const linesUnits = lines.reduce((s, l) => s + l.qty, 0);
  const totalOk =
    expectedTotalCents === null ||
    Math.abs(linesTotalCents - expectedTotalCents) <= 200;
  const unitsOk = expectedUnits === null || linesUnits === expectedUnits;
  return {
    expectedTotalCents,
    linesTotalCents,
    expectedUnits,
    linesUnits,
    matches: totalOk && unitsOk,
  };
}

function cleanDescription(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .replace(/[^A-Za-z0-9 .&/-]/g, '')
    .trim();
}

/** OCR provider that parses text the browser already read (Tesseract.js). */
export class TextOcrProvider implements OcrProvider {
  async extract(text: Buffer | string): Promise<ExtractedInvoice> {
    if (typeof text !== 'string' || text.trim().length < 20) {
      throw new Error('No readable invoice text was sent with the scan.');
    }
    return parseOcrText(text);
  }
}

export interface CatalogProduct {
  id: string;
  name: string;
  barcode: string;
  costCents: number;
}

export type LineMatchStatus = 'matched' | 'unmatched';

export interface MatchedInvoiceLine extends InvoiceLineInput {
  status: LineMatchStatus;
  productId: string | null;
  matchReason: string;
}


/**
 * Match OCR lines to the catalog.
 * A supplied barcode must match exactly. Without one, require a unique exact name.
 * Anything else is 'unmatched' and can never be confirmed or posted.
 */
export function matchInvoiceLines(
  lines: ReadonlyArray<InvoiceLineInput>,
  catalog: ReadonlyArray<CatalogProduct>,
): MatchedInvoiceLine[] {
  const byBarcode = new Map(catalog.map((p) => [p.barcode, p]));

  return lines.map((line) => {
    if (line.barcode) {
      const hit = byBarcode.get(line.barcode);
      if (hit) {
        return { ...line, status: 'matched' as const, productId: hit.id, matchReason: `barcode ${line.barcode}` };
      }
    }
    // Never substitute a similar SKU, flavor or pack size for an unknown UPC.
    const key = line.name.trim().toLowerCase();
    const candidates = line.barcode || !key ? [] :
      catalog.filter((p) => p.name.trim().toLowerCase() === key);
    if (candidates.length === 1) {
      const nameHit = candidates[0];
      return { ...line, status: 'matched' as const, productId: nameHit.id, matchReason: `unique name match: ${nameHit.name}` };
    }
    return {
      ...line,
      status: 'unmatched' as const,
      productId: null,
      matchReason: 'No catalog product matches barcode or name',
    };
  });
}

export interface DraftLine extends MatchedInvoiceLine {
  id: string;
  confirmed: boolean;
}

export interface InvoiceDraft {
  id: string;
  storeId: string;
  supplier: string;
  invoiceNumber: string;
  invoiceDate?: string;
  subtotalCents?: number;
  taxCents?: number;
  surchargeCents?: number;
  totalCents?: number;
  status: 'draft' | 'confirmed' | 'void';
  lines: DraftLine[];
}

/** Build a draft from matched lines. Posts nothing to the ledger. */
export function createDraft(
  input: {
    id: string;
    storeId: string;
    supplier: string;
    invoiceNumber: string;
    invoiceDate?: string;
    subtotalCents?: number;
    taxCents?: number;
    surchargeCents?: number;
    totalCents?: number;
    lines: MatchedInvoiceLine[];
  },
): InvoiceDraft {
  return {
    id: input.id,
    storeId: input.storeId,
    supplier: input.supplier,
    invoiceNumber: input.invoiceNumber,
    invoiceDate: input.invoiceDate,
    subtotalCents: input.subtotalCents,
    taxCents: input.taxCents,
    surchargeCents: input.surchargeCents,
    totalCents: input.totalCents,
    status: 'draft',
    lines: input.lines.map((line, i) => ({
      ...line,
      id: `${input.id}-line-${i + 1}`,
      confirmed: false,
    })),
  };
}

export interface ReceiveMovementInput {
  storeId: string;
  productId: string;
  qty: number;
  costCents: number;
  note: string;
}

export interface ConfirmResult {
  draft: InvoiceDraft;
  /** Receive movements to post — one per confirmed line, nothing else. */
  movements: ReceiveMovementInput[];
}

/**
 * Confirm a subset of a draft's lines.
 *
 * - Only lines in the draft can be confirmed (unknown ids are rejected).
 * - Unmatched lines can never be confirmed.
 * - Zero confirmed lines is rejected — confirming nothing posts nothing.
 * - Confirming is idempotent per line only in the sense that re-confirming
 *   an already-confirmed line is rejected; a second confirm call with new
 *   line ids posts only those new lines.
 * Returns the updated draft plus the exact Receive movements to post.
 * The caller persists both inside one transaction.
 */
export function confirmLines(
  draft: InvoiceDraft,
  lineIds: ReadonlyArray<string>,
): ConfirmResult {
  if (draft.status !== 'draft') {
    throw new Error(`Invoice ${draft.id} is ${draft.status}, not a draft`);
  }
  if (lineIds.length === 0) {
    throw new Error('No lines selected: confirming zero lines posts nothing');
  }

  const byId = new Map(draft.lines.map((l) => [l.id, l]));
  const movements: ReceiveMovementInput[] = [];

  for (const lineId of lineIds) {
    const line = byId.get(lineId);
    if (!line) {
      throw new Error(`Line ${lineId} is not part of invoice ${draft.id}`);
    }
    if (line.confirmed) {
      throw new Error(`Line ${lineId} (${line.name}) was already confirmed`);
    }
    if (line.status !== 'matched' || !line.productId) {
      throw new Error(
        `Line ${lineId} (${line.name}) is unmatched and cannot be confirmed`,
      );
    }
    line.confirmed = true;
    if (line.qty !== 0) movements.push({
      storeId: draft.storeId,
      productId: line.productId,
      qty: line.qty,
      costCents: line.unitCostCents,
      note: `Invoice ${draft.invoiceNumber} (${draft.supplier})`,
    });
  }

  if (movements.length === 0 && !draft.lines.some((l) => l.confirmed)) {
    throw new Error('No lines confirmed: confirming zero lines posts nothing');
  }

  const updated: InvoiceDraft = {
    ...draft,
    status: draft.lines.every((l) => l.confirmed || l.status === 'unmatched')
      ? 'confirmed'
      : 'draft',
    lines: draft.lines.map((l) => ({ ...l })),
  };
  return { draft: updated, movements };
}

/* ------------------------------------------- accuracy checks (v0.4.0) */

export interface DuplicateInvoice {
  supplier: string;
  invoiceNumber: string;
  status: string;
  createdAt: string;
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * Plain-language warnings to review before confirming a draft:
 * duplicate invoice, unmatched lines (they never post), zero-cost
 * lines, and unit costs that jump far from the catalog cost (the
 * classic OCR misread: $1.68 read as $7.68). Warnings never block —
 * a human decides; the draft still posts nothing by itself.
 */
export function invoiceWarnings(
  lines: ReadonlyArray<MatchedInvoiceLine>,
  catalogById: ReadonlyMap<string, { name: string; costCents: number }>,
  duplicate: DuplicateInvoice | null,
): string[] {
  const warnings: string[] = [];

  if (duplicate) {
    const when = new Date(duplicate.createdAt).toLocaleDateString('en-US');
    warnings.push(
      `Possible duplicate: invoice ${duplicate.invoiceNumber} from ${duplicate.supplier} was already scanned on ${when} (${duplicate.status}). Confirming both would double-count this delivery.`,
    );
  }

  const unmatched = lines.filter((l) => l.status === 'unmatched');
  if (unmatched.length > 0) {
    warnings.push(
      `${unmatched.length} line${unmatched.length === 1 ? '' : 's'} did not match a catalog product (${unmatched
        .map((l) => l.name)
        .slice(0, 3)
        .join(', ')}${unmatched.length > 3 ? ', …' : ''}). Unmatched lines never post to stock.`,
    );
  }

  for (const line of lines) {
    if (line.unitCostCents === 0) {
      warnings.push(
        `"${line.name}" has a $0.00 unit cost — check the scan before confirming.`,
      );
      continue;
    }
    if (line.status === 'matched' && line.productId) {
      const catalog = catalogById.get(line.productId);
      if (catalog && catalog.costCents > 0) {
        const change = (line.unitCostCents - catalog.costCents) / catalog.costCents;
        if (Math.abs(change) >= 0.2) {
          warnings.push(
            `"${catalog.name}" cost ${dollars(line.unitCostCents)} on this invoice vs ${dollars(catalog.costCents)} in the catalog (${change > 0 ? '+' : ''}${Math.round(change * 100)}%) — real price change, or a misread?`,
          );
        }
      }
    }
  }

  return warnings;
}

// --- Dec 29 live-retest cleanup (applies to EVERY reader: vision rows,
// raw OCR text, and AI-structured lines, which previously bypassed it) ---

function plausibleInvoiceNumberInner(v: string | null | undefined): string {
  const s = String(v ?? '').trim().replace(/^[#:\s]+/, '').replace(/[\s,;]+$/, '');
  if (s.length < 4 || s.length > 24) return '';
  if (!/\d/.test(s)) return ''; // PSA / ahead / other OCR words
  if (!/^[A-Za-z0-9][A-Za-z0-9\-/#]*$/.test(s)) return '';
  if (/^(19|20)\d{2}$/.test(s)) return '';
  if (/^(invoice|total|date|store|vendor|ahead|exception)$/i.test(s)) return '';
  return s;
}

export function extractInvoiceDate(text: string | null | undefined): string {
  const t = String(text ?? '');
  const iso = t.match(/\b(20\d{2})\s*[-/.]\s*(0?[1-9]|1[0-2])\s*[-/.]\s*(0?[1-9]|[12]\d|3[01])\b/);
  const m = iso
    ? { y: +iso[1], mo: +iso[2], d: +iso[3] }
    : (() => {
        const x = t.match(/\b(0?[1-9]|1[0-2])\s*[-/.]\s*(0?[1-9]|[12]\d|3[01])\s*[-/.]\s*(20\d{2}|\d{2})\b/);
        return x ? { mo: +x[1], d: +x[2], y: x[3].length === 2 ? 2000 + +x[3] : +x[3] } : null;
      })();
  if (!m || m.y < 2020 || m.y > 2035 || m.d > 31) return '';
  const dt = new Date(Date.UTC(m.y, m.mo - 1, m.d));
  if (dt.getUTCMonth() !== m.mo - 1 || dt.getUTCDate() !== m.d) return '';
  return dt.toISOString().slice(0, 10);
}

const SUMMARY_NAME_RE = /^(subtotal|total|tax|sales tax|amount due|balance due|grand total|invoice total|net total|total due|total amount|payment|tender|change|savings|total savings|discount|total discount|fee|fees|fuel fee|fuel charge|delivery fee|delivery charge|service fee|service charge|handling fee|processing fee|convenience fee|surcharge|environmental fee|regulatory fee|deposit|bottle deposit|promo|coupon|rebate|allowance|credit memo|category total)/i;
const SAVINGS_SUMMARY_RE = /^\W*(instant\s+savings?|total\s+savings?|savings?\s+total|you\s+saved)\W*$/i;
const SAVINGS_LINE_RE = /\b(inst\.?\s*sv|instant\s+savings?|savings?|discount|promo(?:tion)?|coupon|rebate|markdown)\b/i;
const HEADER_GARBAGE_RE =
  /^\W*(7\s*-?\s*)?(eleven|exception(\s+report)?|invoice|store|vendor|supplier)\b[\w\s-]*$/i;

function normTokens(name: string): string[] {
  return String(name ?? '')
    .toUpperCase()
    .replace(/\b\d{8,14}\b/g, ' ') // UPCs embedded in raw names
    .replace(/^\s*(?=[A-Z0-9-]*\d)[A-Z0-9]{3,}[- ]+(?=\D)/, ' ') // leading item code, best effort
    .replace(/[^A-Z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w && !/^(EA|EACH|CASE|CS|CT|PK|PACK|BX|BOX)$/.test(w));
}

type CleanableLine = {
  name: string; barcode?: string | null; itemCode?: string | null;
  qty: number; unitCostCents: number; totalCents?: number | null; discountCents?: number | null; note?: string | null;
};

function lineTotal(l: CleanableLine): number {
  return l.totalCents != null ? l.totalCents : Math.round((l.qty || 0) * (l.unitCostCents || 0));
}
function sameMoney(a: number, b: number): boolean {
  return a !== 0 && b !== 0 && Math.abs(a - b) <= 1;
}

const GENERIC_TOKENS = new Set(['oil','motor','engine','fluid','oz','fl','ct','count','pack','each','ea','case','box','unit','units','item','product','size','large','small','regular','original','formula','strength','plus','ultra','advanced','professional','premium','quality','brand','the','and','for','with']);
function editDistance(a: string, b: string): number {
  const dp = Array.from({length: a.length + 1}, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    dp[i][j] = Math.min(dp[i-1][j] + 1, dp[i][j-1] + 1, dp[i-1][j-1] + (a[i-1] === b[j-1] ? 0 : 1));
  return dp[a.length][b.length];
}
function tokensFuzzyMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const min = Math.min(a.length, b.length);
  if (min >= 4 && (a.startsWith(b) || b.startsWith(a)) && Math.abs(a.length - b.length) <= 3) return true;
  if (min >= 8) return editDistance(a, b) <= 2;
  if (min >= 5) return editDistance(a, b) <= 1;
  return false;
}
// Garbage $0 header fragments ("18", "TOB", "sam's club") from vision/OCR.
// Never drops qty-0 exception lines or coded lines: those must surface.
export function isGarbageZeroLine(l: CleanableLine): boolean {
  if ((l.discountCents ?? 0) > 0) return false;
  if ((l.discountCents ?? 0) > 0) return false;
  if ((l.qty ?? 0) === 0) return false;
  if (l.barcode || l.itemCode) return false;
  if ((l.unitCostCents || 0) !== 0) return false;
  if (l.totalCents != null && l.totalCents !== 0) return false;
  const name = String(l.name ?? '').trim();
  if (!name) return true;
  if (/^\d+$/.test(name)) return true;
  if (/^(tob|sam'?s\s*club|sams\s*club|club|store|receipt|invoice|total|subtotal)$/i.test(name)) return true;
  if (/^[A-Za-z]{1,3}$/.test(name)) return true;
  if (normTokens(name).length === 0) return true;
  return false;
}
function namesMatch(a: string, b: string): boolean {
  const ta = normTokens(a), tb = normTokens(b);
  if (!ta.length || !tb.length) return false;
  const sa = new Set(ta), sb = new Set(tb);
  const inter = [...sa].filter((w) => sb.has(w)).length;
  const union = new Set([...sa, ...sb]).size;
  if (inter === Math.min(sa.size, sb.size) && inter >= 1 && Math.min(sa.size, sb.size) >= 2) return true;
  // Garbled duplicate forms (vision vs OCR): same-cost gate is in
  // isDuplicate; here a shared distinctive (brand) token plus fuzzy
  // token overlap is enough, e.g. JERGENS ULTRA HEALNG vs Jergens Lotion.
  const shared = [...sa].filter((w) => [...sb].some((x) => tokensFuzzyMatch(w, x)));
  const distinctive = shared.filter((w) => w.length >= 3 && !/\d/.test(w) && !GENERIC_TOKENS.has(w));
  const minSize = Math.min(sa.size, sb.size);
  if (distinctive.length >= 1 && shared.length >= 2) return true;
  if (distinctive.length >= 1 && shared.length >= Math.ceil(minSize / 2)) return true;
  if (ta[0] && tb[0] && ta[0].length >= 3 && !GENERIC_TOKENS.has(ta[0]) && tokensFuzzyMatch(ta[0], tb[0]) && minSize <= 3) return true;
  if (inter / union >= 0.6) return true;
  // OCR-truncated raw name: shared first two significant tokens
  return ta.length >= 2 && tb.length >= 2 && ta[0] === tb[0] && ta[1] === tb[1];
}
function isDuplicate(a: CleanableLine, b: CleanableLine): boolean { const aZero = !a.unitCostCents && !(a.totalCents ?? 0); const bZero = !b.unitCostCents && !(b.totalCents ?? 0); if (aZero !== bZero) { const sameCode = (!!a.barcode && a.barcode === b.barcode) || (!!a.itemCode && a.itemCode === b.itemCode); const qtyOk = !a.qty || !b.qty || a.qty === b.qty; if (qtyOk && (sameCode || namesMatch(a.name, b.name))) return true; }
  const core = (n: string) => n.toLowerCase().replace(/^\d+\s+/,'').replace(/\b\d+pk\b/g,'').replace(/[^a-z0-9]+/g,' ').trim();
  if (a.totalCents && a.totalCents === b.totalCents && core(a.name) && (core(a.name).includes(core(b.name)) || core(b.name).includes(core(a.name)))) return true;
  const money =
    sameMoney(lineTotal(a), lineTotal(b)) ||
    (sameMoney(a.unitCostCents, b.unitCostCents) && a.qty === b.qty) ||
    (sameMoney(a.unitCostCents, lineTotal(b)) && (a.qty <= 1 || b.qty <= 1)) ||
    (sameMoney(lineTotal(a), b.unitCostCents) && (a.qty <= 1 || b.qty <= 1));
  if (!money) return (lineTotal(a) === 0 && lineTotal(b) === 0 && a.name.trim().toLowerCase() === b.name.trim().toLowerCase()) || (!!a.barcode && a.barcode === b.barcode && namesMatch(a.name, b.name));
  if (a.barcode && b.barcode && a.barcode !== b.barcode) return false;
  if (a.barcode && b.barcode && String(a.barcode) === String(b.barcode)) return true;
  if (a.itemCode && b.itemCode && String(a.itemCode) === String(b.itemCode) && namesMatch(a.name, b.name)) return true;
  if (!a.unitCostCents && !b.unitCostCents && !a.barcode && !b.barcode) return a.name.trim().toLowerCase() === b.name.trim().toLowerCase();
  return namesMatch(a.name, b.name);
}
function lineScore(l: CleanableLine): number {
  let s = 0;
  if (l.barcode) s += 3;
  if (l.itemCode) s += 1;
  if (l.totalCents != null) s += 1;
  if (!/^\s*\d{4,}\b/.test(l.name)) s += 2; // structured/clean name over raw
  if (l.name.length >= 8 && l.name.length <= 60) s += 1;
  return s;
}

export function pricedLineCount(lines: CleanableLine[]): number {
  return lines.filter((l) => (l.unitCostCents || 0) !== 0 || (l.totalCents ?? 0) !== 0).length;
}
// When vision/AI returns only garbage $0 header fragments, receipt item
// lines from OCR must survive: merge then clean (garbage dropped, dedupe).
function supplementInvoiceLinesInner<T extends CleanableLine>(primary: T[], extra: T[], opts?: { invoiceTotalCents?: number }): T[] {
  const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
  const fresh = extra.filter((g: any) => !primary.some((o: any) => {
    const gb = digits(g.barcode), ob = digits(o.barcode);
    if (gb.length >= 6 && gb === ob) return true;
    const gc = String(g.itemCode ?? '').trim().toLowerCase(), oc = String(o.itemCode ?? '').trim().toLowerCase();
    if (gc && gc === oc) return true;
    return namesMatch(String(o.name ?? ''), String(g.name ?? '')) || (skeleton(String(o.name ?? '')).length >= 4 && skeleton(String(o.name ?? '')) === skeleton(String(g.name ?? '')));
  }));
  return cleanInvoiceLines([...primary, ...fresh], opts);
}
export function shouldUseVisionCandidate(currentScore: number, currentLines: number, visionScore: number, visionLines: number, visionText: string): boolean {
  if (visionScore >= currentScore) return visionLines > 0;
  const sevenEleven = /7[\s-]?eleven/i.test(visionText);
  return sevenEleven && visionLines >= Math.max(5, Math.ceil(currentLines * 0.85)) && visionScore >= currentScore * 0.9;
}
export function mergeParsedHeader<T extends Record<string, any>>(prev: T, next: Record<string, any>): T {
  const out: Record<string, any> = { ...prev };
  for (const [k, v] of Object.entries(next ?? {})) if (v !== null && v !== undefined && v !== '' && v !== 0) out[k] = v;
  return out as T;
}
// Live-retest fixes: AI header values can be comma-truncated ($1,007.79 -> $7.79)
// or zero/blank (United) while OCR raw text has a coherent header. Prefer the
// OCR header when it is internally coherent or the AI value is missing/truncated.
export function mergeInvoiceHeader<T extends Record<string, any>>(extracted: T, recon: Record<string, any>): T {
  const out: Record<string, any> = { ...extracted };
  const generic = /^(other|unknown|supplier|vendor|n\/?a|none|-)$/i;
  if (!out.supplier || generic.test(String(out.supplier).trim())) out.supplier = recon.supplier || out.supplier;
  if (!out.invoiceNumber) out.invoiceNumber = recon.invoiceNumber || out.invoiceNumber;
  if (!out.invoiceDate) out.invoiceDate = recon.invoiceDate || out.invoiceDate;
  const pos = (v: any) => (typeof v === 'number' && v > 0 ? v : null);
  const rSub = pos(recon.subtotalCents), rTax = pos(recon.taxCents) ?? 0;
  const rSur = pos(recon.surchargeCents) ?? 0, rSav = pos(recon.savingsCents) ?? 0, rTot = pos(recon.totalCents);
  const reconCoherent = !!(rTot && rSub && (Math.abs(rSub - rSav + rTax + rSur - rTot) <= Math.max(200, rTot * 0.02) || Math.abs(rSub + rTax + rSur - rTot) <= Math.max(200, rTot * 0.02)));
  const eTot = pos(out.totalCents);
  // Truncation: 100779 -> 779 / 15779, or total far below its own subtotal.
  const truncated = !!(rTot && eTot && rTot > eTot * 1.5) || !!(rTot && eTot && eTot < rTot && (rTot % 1000 === eTot % 1000 || eTot < (pos(out.subtotalCents) ?? rSub ?? 0) * 0.9));
  if (rTot && (!eTot || truncated || (reconCoherent && eTot !== rTot && Math.abs((pos(out.subtotalCents) ?? 0) - (pos(out.savingsCents) ?? rSav) + (pos(out.taxCents) ?? 0) + (pos(out.surchargeCents) ?? 0) - eTot) > Math.abs(rSub! - rSav + rTax + rSur - rTot)))) {
    out.totalCents = rTot;
    if (rSub) out.subtotalCents = rSub;
    if (pos(recon.taxCents)) out.taxCents = recon.taxCents;
    if (pos(recon.surchargeCents)) out.surchargeCents = recon.surchargeCents;
    if (rSav) out.savingsCents = rSav;
  } else {
    if (!pos(out.subtotalCents) && rSub) out.subtotalCents = rSub;
    if (!pos(out.taxCents) && pos(recon.taxCents)) out.taxCents = recon.taxCents;
    if (!pos(out.surchargeCents) && pos(recon.surchargeCents)) out.surchargeCents = recon.surchargeCents;
    if (!eTot && rTot) out.totalCents = rTot;
  }
  return out as unknown as T;
}
const JUNK_LINE_RE = /^(.*(subtotal|grand total|total cases|pallets? delivered|delivered total).*|visa|master\s?card|amex|american express|discover|debit|credit( card)?|card( payment)?|payment|tender(ed)?|cash|change( due)?|amount (due|paid|tendered)|balance( due)?|inst\.?\s*(sv|savings?)?|instant savings?|total savings?|you saved|savings? total)\b/i;
const SAVINGS_ANY_RE = /\b(inst\.?\s*sv|instant\s+savings?|savings?|discount|promo(?:tion)?|coupon|rebate|markdown)\b/i;
function skeleton(name: string): string { return name.replace(/^\s*raw[-\s]+/i,'').replace(/^\s*\d{3,}[-\s]+/,'').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/(.)\1+/g, '$1'); }
function preprocessLines<T extends Record<string, any>>(lines: T[]): T[] {
  const kept: T[] = [];
  for (const raw of lines) {
    const l: Record<string, any> = { ...raw };
    const name = String(l.name ?? '').trim();
    if (!name) continue;
    const amt = Math.abs(l.discountCents || l.lineTotalCents || l.totalCents || l.unitCostCents || 0);
    if (SAVINGS_ANY_RE.test(name) && !/^\W*(total|you saved|instant savings?|savings?( total)?)/i.test(name)) {
      // Savings are discounts, never positive merchandise rows.
      if (amt > 0) { kept.push({ ...l, qty: 1, unitCostCents: 0, lineTotalCents: 0, totalCents: 0, discountCents: amt } as unknown as T); }
      continue;
    }
    if (JUNK_LINE_RE.test(name) || /pallets|subtotal|total cases|grand total/i.test(name)) continue;
    
    kept.push(l as T);
  }
  // Garbled-repeat dedupe (United OTHER + generic re-read): same skeleton name
  // with same qty or same money, even if barcode/name spelling was garbled.
  const out: T[] = [];
  for (const l of kept) {
    const dup = out.findIndex((o: any) => skeleton(String(o.name)) === skeleton(String(l.name)) && skeleton(String(l.name)).length >= 4 && (o.qty === l.qty && (((o.lineTotalCents || o.totalCents || 0) === (l.lineTotalCents || l.totalCents || 0) && ((o.lineTotalCents || o.totalCents || 0) !== 0 || (o.discountCents || 0) > 0)) || (o.unitCostCents && o.unitCostCents === l.unitCostCents))));
    if (dup >= 0) { const o: any = out[dup]; if (o.discountCents && (l as any).discountCents) { out[dup] = { ...o, discountCents: Math.max(o.discountCents,(l as any).discountCents) }; continue; } if (!o.barcode && (l as any).barcode) out[dup] = l; continue; }
    out.push(l);
  }
  return out;
}
function cleanInvoiceLinesInner<T extends CleanableLine>(
  lines: T[] | null | undefined,
  opts: { invoiceTotalCents?: number | null } = {},
): T[] {
  lines = preprocessLines(lines as any) as typeof lines;
  const total = opts.invoiceTotalCents ?? null;
  const kept: T[] = [];
  for (const raw of lines ?? []) {
    const l: T = { ...raw, name: String(raw.name ?? '').trim() };
    if (!l.name) continue;
    if (isGarbageZeroLine(l)) continue;
    if ((l.qty ?? 0) === 0 && !(l as any).note) (l as any).note = 'Net 0 exception - verify quantity';
    if (SUMMARY_NAME_RE.test(l.name) || SAVINGS_SUMMARY_RE.test(l.name)) continue;
    if (/\b(cases?|pallets?)\b/i.test(l.name) && /\b(total|delivered|count)\b/i.test(l.name)) continue;
    l.name = l.name.replace(/^exception(?:\s+report)?\b\s*[-:]*\s*/i, '').trim(); if (!l.name) continue; if (/^\W*(7\s*-?\s*)?eleven\b/i.test(l.name)) continue; if (HEADER_GARBAGE_RE.test(l.name) && !l.barcode) continue;
    if (/^(final|exception|upc)\b/i.test(l.name) && !l.barcode) continue;
    if (/\b(eleven|exception)\b/i.test(l.name) && !l.barcode) continue;
    const amt = Math.abs(lineTotal(l));
    // Garbled total-as-line, e.g. Sam's "emit x" at exactly the invoice total.
    if (total && amt === Math.abs(total) && normTokens(l.name).length <= 3 && !/\d/.test(l.name)) continue;
    if (SAVINGS_LINE_RE.test(l.name) || l.unitCostCents < 0 || (l.totalCents ?? 0) < 0) {
      const amt = Math.abs(l.discountCents || l.totalCents || l.unitCostCents * Math.max(1, l.qty || 1));
      l.discountCents = Math.min(5000000, Math.round(amt)); l.unitCostCents = 0; l.totalCents = 0; l.qty = 1;
      l.note = l.note ?? `Discount $${(l.discountCents / 100).toFixed(2)}`;
    }
    const dupIdx = kept.findIndex((k) => isDuplicate(k, l));
    if (dupIdx >= 0) {
      const cur = kept[dupIdx];
      const lZero = !l.unitCostCents && !(l.totalCents ?? 0); const kZero = !cur.unitCostCents && !(cur.totalCents ?? 0); const better = lZero !== kZero ? (lZero ? cur : l) : lineScore(l) > lineScore(cur) ? l : cur;
      const other = better === l ? cur : l;
      kept[dupIdx] = {
        ...better,
        barcode: better.barcode || other.barcode || null,
        itemCode: better.itemCode || other.itemCode || null,
      };
      continue;
    }
    kept.push(l);
  }
  for (const l of kept) { l.qty=Math.min(100000,Math.max(0,Math.round(Number(l.qty)||0))); l.unitCostCents=Math.min(500000,Math.max(0,Math.round(Number(l.unitCostCents)||0))); if(l.totalCents!=null) l.totalCents=Math.min(10000000,Math.max(0,Math.round(Number(l.totalCents)||0))); }
  return kept;
}

const EXCEPTION_HEADER_WORDS = new Set([
  'UPC','ITEM','DESCRIPTION','EXPECTED','RECEIVED','NET','VARIANCE','QTY','QUANTITY',
  'COST','PRICE','ELEVEN','EXCEPTION','REPORT','STORE','VENDOR','DATE','INVOICE',
  'ORDERED','SHIPPED','DELIVERED','TOTAL','CASE','CASES',
]);

// Rotated/garbled 7-Eleven exception rows: columns may arrive in any order,
// UPCs may contain OCR O/l/I, qty may be labelled net/net2, price may be absent.
function parseExceptionRow(rawLine: string): InvoiceLineInput | null {
  const line = rawLine.replace(/\s+/g, ' ').trim();
  if (!line || HEADER_GARBAGE_RE.test(line)) return null;
  const upcMatch = line.match(/\b[0-9OIl]{10,14}\b/);
  const barcode = upcMatch
    ? upcMatch[0].replace(/[Oo]/g, '0').replace(/[Il]/g, '1')
    : null;
  const money = [...line.matchAll(/-?\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}\b/g)]
    .map((m) => Math.round(parseFloat(m[0].replace(/[$,]/g, '')) * 100));
  const netMatch = line.match(/\bnet\s*[:#]?\s*(-?\d{1,4})\b/i);
  let rest = line;
  if (upcMatch) rest = rest.replace(upcMatch[0], ' ');
  rest = rest
    .replace(/-?\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}\b/g, ' ')
    .replace(/\bnet\s*[:#]?\s*-?\d{1,4}\b/i, ' ')
    .replace(/\b\d{1,2}[-/]\d{1,2}[-/](?:\d{2}|\d{4})\b/g, ' ');
  const ints = [...rest.matchAll(/(?:^|\s)(-?\d{1,4})(?=\s|$)/g)].map((m) => parseInt(m[1], 10));
  const words = rest
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w && !EXCEPTION_HEADER_WORDS.has(w.toUpperCase()))
    .filter((w) => /[A-Za-z]/.test(w));
  const name = words.join(' ').trim();
  if ((!name || !/[A-Za-z]{3,}/.test(name)) && !barcode) return null; const itemName = /[A-Za-z]{3,}/.test(name) ? name : `Barcode ${barcode}`; if (!/[A-Za-z]{3,}/.test(name) && !money.length && ints.length < 3) return null;

  let qty: number;
  const delM = line.match(/\b(?:delivered|delivery|received)\D{0,12}(\d+)\b/i); if (!barcode && !netMatch && ints.length < 3 && !/delivered|delivery|received/i.test(line)) return null; const retM = line.match(/\b(?:returned|returns?|shortage|short)\D{0,12}(\d+)\b/i);
  if (delM) qty = Math.max(0, parseInt(delM[1], 10) - (retM ? parseInt(retM[1], 10) : 0));
  else if (netMatch) qty = Math.max(0, parseInt(netMatch[1], 10));
  else if (ints.length >= 4 && ints[ints.length-4] - ints[ints.length-3] - ints[ints.length-2] === ints[ints.length-1]) qty = ints[ints.length-1];
  else if (barcode && ints.length === 3) qty = ints[1];
  else if (ints.length === 2) qty = barcode ? ints[1] : Math.max(0, ints[0] - ints[1]);
  else if (ints.length === 3) qty = Math.max(0, ints[0] >= ints[1] ? ints[1] - ints[2] : ints[0] - ints[1]);
  else if (ints.length > 3) qty = ints[ints.length-1];
  else qty = ints.length ? ints[ints.length-1] : 0;
  const lastMoney = money.length ? money[money.length - 1] : 0; const prevMoney = money.length > 1 ? money[money.length - 2] : 0; const unit = qty > 1 && prevMoney && Math.abs(prevMoney * qty - lastMoney) <= qty ? prevMoney : lastMoney; return { name: itemName, barcode: barcode ?? undefined, qty, unitCostCents: unit, totalCents: qty > 1 && unit === prevMoney ? lastMoney : qty * unit };
}

// --- Winner-path finalization (live /scan) ---
const PAYMENT_JUNK_RE=/\b(visa\s?card|visa|master\s?card|amex|american express|discover card|debit card|credit card|tender(ed)?|payment|amount tendered|change due|cash tendered|card number|auth(orization)? code|approved)\b/i;
const HEADER_JUNK_RE=/(grand total|subtotal|total cases|total due|balance due|^cases$)|(7[\s-]?eleven|welcome|thank you|store\s*#|register|cashier|transaction\s*#|receipt\s*#|phone|www\.|https?:|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b|\b\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}\b|\b\d{1,2}:\d{2}\s*(am|pm)?\b|\b\d+\s+[A-Za-z ]+\b(street|avenue|road|boulevard|drive|lane|highway|st|ave|rd|blvd|dr|ln|hwy)\b\.?|\b[A-Za-z ]+,\s*[A-Z]{2}\s+\d{5}\b)/i;
const SAVINGS_JUNK_RE=/\b(inst\.?\s*sv|instant savings?|savings?|discount|promo(tion)?|coupon|rebate|member price)\b/i;
const lineAmt=(l:any)=>Math.abs(Number(l?.lineTotalCents)||Number(l?.totalCents)||((Number(l?.qty)||1)*(Number(l?.unitCostCents)||0))||0);
const lineNet=(l:any)=>((Number(l?.qty)||1)*(Number(l?.unitCostCents)||0)||Number(l?.lineTotalCents)||0)-(Number(l?.discountCents)||0);
function moneyInName(name:string){const m=[...String(name).matchAll(/-?\$?\s*((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})/g)];return m.length?Math.round(parseFloat(m[m.length-1][1].replace(/,/g,''))*100):0;}
export function capDiscountsToSavings(lines:any[],savingsCents?:number|null){if(savingsCents==null||!Number.isFinite(Number(savingsCents))||Number(savingsCents)<=0)return lines;const target=Math.max(0,Math.round(Number(savingsCents)));const out=(lines||[]).map((l:any)=>({...l,discountCents:Math.max(0,Math.round(Number(l?.discountCents)||0))}));if(!out.length)return out;const have=out.reduce((a:number,l:any)=>a+l.discountCents,0);if(have===target)return out;if(have>0){let assigned=0;for(const l of out){l.discountCents=Math.floor(l.discountCents*target/have);assigned+=l.discountCents;}let rem=target-assigned;const order=[...out].sort((a:any,b:any)=>b.discountCents-a.discountCents);for(let i=0;rem>0;i=(i+1)%order.length){order[i].discountCents++;rem--;}return out;}let bi=0;out.forEach((l:any,i:number)=>{if(Math.abs(Number(l.unitCostCents)||0)*Math.max(1,Number(l.qty)||1)>Math.abs(Number(out[bi].unitCostCents)||0)*Math.max(1,Number(out[bi].qty)||1))bi=i;});out[bi].discountCents=target;return out;}
export function normalizeQtyInName(l:any){if(!l||typeof l.name!=='string')return l;let name=l.name.trim().replace(/\s+/g,' ');let qty=l.qty==null?1:Number(l.qty);if(Number.isNaN(qty))qty=1;const size=/^(oz|ounce|ounces|ct|count|pk|pack|packs|bx|box|cs|case|ml|l|liter|litre|g|gram|kg|lb|lbs|in|inch|gal|qt|pt|fl|up|hour|hr|day|mg|mcg|iu)$/i;const setQ=(q:number,n:string)=>{if(q>0&&q<=999&&/[A-Za-z]{2}/.test(n)){if(qty<=1)qty=q;name=n.trim();}};let m=name.match(/^(\d{4,14})\s+(\d{1,3})\s+(?:x\s+|ea\s+|each\s+|cs\s+|case\s+)?([A-Za-z].*)$/i);if(m&&!size.test(m[3].split(/\s+/)[0]))setQ(Number(m[2]),m[3]);m=name.match(/^(\d{1,3})\s*(?:x|@|ea|each|cs|case|units?)\s*[-:]?\s*([A-Za-z].*)$/i);if(m)setQ(Number(m[1]),m[2]);m=name.match(/^(\d{1,3})\s+([A-Za-z][A-Za-z0-9&'./-]*(?:\s+.*)?)$/);if(m&&!size.test(m[2].split(/\s+/)[0]))setQ(Number(m[1]),m[2]);m=name.match(/^(.+?)\s+(\d{1,3})\s*(?:x|ea|each|cs|case|units?)$/i);if(m)setQ(Number(m[2]),m[1]);m=name.match(/^(.+?)\s+x\s*(\d{1,3})$/i);if(m)setQ(Number(m[2]),m[1]);m=name.match(/^([A-Za-z].+?)\s+(\d{1,3})$/);if(m&&qty<=1&&Number(m[2])>1&&!/\b(bx|cs|pk|ct|oz|pack|box|case|count)\b/i.test(m[1]))setQ(Number(m[2]),m[1]);name=name.replace(/^(?:\d{6,14}\s+)+/,'').trim();const total=Number(l.totalCents||0);let unit=Number(l.unitCostCents||0);if(qty>1&&total>0&&(!unit||unit===total))unit=Math.round(total/qty);return{...l,name,qty,unitCostCents:unit||l.unitCostCents,totalCents:total||(unit?unit*qty:l.totalCents)};}
export function cleanInvoiceLines(lines:any[],opts?:any){lines=expandMergedLines(lines||[]).map(normalizeQtyInName);if(opts?.invoiceTotalCents>0){const _ps=(lines||[]).filter((l:any)=>!isGarbageInvoiceLine(l)).reduce((a:number,l:any)=>a+Math.max(0,lineAmt(l)-Number(l.discountCents||0)),0);if(_ps>Number(opts.invoiceTotalCents)*2)opts={...opts,invoiceTotalCents:0};} lines=lines.filter((l:any)=>{const q=Number(l.qty); return !(q>=2015&&q<=2035);}); lines=lines.filter((l:any)=>!isGarbageInvoiceLine(l));
  const total=Number(opts?.invoiceTotalCents)||0;
  lines=(lines||[]).filter((l:any)=>!(total>0&&lineAmt(l)===total&&((String(l?.name||'').replace(/[^A-Za-z]/g,'').length<=6)||/emit|total/i.test(l?.name||'')))); const pricedSum=(lines||[]).filter((l:any)=>!SAVINGS_JUNK_RE.test(l?.name||'')).reduce((a:number,l:any)=>a+lineNet(l),0);
  const _savSeen2=new Set<string>();const _savAttachSeen=new Set<string>();const savingsTotal=(lines||[]).filter((l:any)=>SAVINGS_JUNK_RE.test(l?.name||'')).reduce((a:number,l:any)=>{const amt=Math.abs(Number(l.discountCents)||0)||lineAmt(l)||moneyInName(l.name||'');const k=String(l.name||'').toLowerCase().replace(/[^a-z0-9]+/g,' ')+'|'+amt;if(_savSeen2.has(k))return a;_savSeen2.add(k);return a+amt;},0);
  const subOpt=Number(opts?.subtotalCents||opts?.targetCents)||0; const taxOpt=Number(opts?.taxCents)||0; const alreadyNet=!!(total&&pricedSum>0&&((subOpt&&Math.abs(pricedSum-subOpt)<=100&&Math.abs(subOpt+taxOpt-total)<=100)||(!subOpt&&pricedSum<=total&&total-pricedSum<=Math.max(100,pricedSum*0.1)))); let savingsToAttach=0; let itemSavings=0;
  const out:any[]=[];
  for(const l of lines||[]){
    const name=String(l?.name||'');
if(/^(invoice|tax|total|subtotal|balance|amount due|delivered|delivery|dur delivered)/i.test(name)||/invoice|delivered/i.test(name)||(l.qty>=2019&&l.qty<=2030&&/total|delivered|count|store|date|receipt|welcome|eleven|invoice|copy/i.test(name))) continue;
    if(!l?.barcode && (PAYMENT_JUNK_RE.test(name)||HEADER_JUNK_RE.test(name))) continue;
    if(!l?.barcode && /\b(fee|charge|surcharge|subtotal|grand total|total due|amount due|balance due|category total|sales tax|bottle deposit)\b/i.test(name) && !/\bcoffee\b/i.test(name)) continue;
    if(/\b(total|subtotal)\s*$/i.test(name.trim())) continue;
    if(name.replace(/[^A-Za-z]/g,'').length<3 && !l?.barcode) continue;
    if(name.replace(/[^A-Za-z]/g,'').length<3 && l?.barcode) (l as any).name=`Barcode ${l.barcode}`;
    if(/(inst sv|savings)/i.test(name)&&!/^(total|instant|you saved)/i.test(name)&&out.length){const amt0=Math.abs(Number(l.discountCents)||Number(l.totalCents)||Number(l.unitCostCents)||0);if(amt0>0){const k=name.toLowerCase().replace(/[^a-z0-9]+/g,' ')+'|'+amt0;if(!_savAttachSeen.has(k)){_savAttachSeen.add(k);const q=out[out.length-1];q.discountCents=(q.discountCents?q.discountCents:0)+amt0;}}continue;continue;}if(SAVINGS_JUNK_RE.test(name)){
      const amt=Math.abs(Number(l.discountCents)||0)||lineAmt(l)||moneyInName(name); if(/total savings|total discount/i.test(name)) savingsToAttach=Math.max(savingsToAttach,amt); else {const k=name.toLowerCase().replace(/[^a-z0-9]+/g,' ')+'|'+amt;if(!_savAttachSeen.has(k)){_savAttachSeen.add(k);itemSavings+=amt;}} continue;
    }
    out.push({...l});
  }
  let cleaned=cleanInvoiceLinesInner(out,opts); if(!cleaned.length) cleaned=out;
  const merged:any[]=[];
  for(const l of cleaned){
    const name=String(l?.name||'');
    if(!l?.barcode && (PAYMENT_JUNK_RE.test(name)||HEADER_JUNK_RE.test(name))) continue;
    if((SAVINGS_JUNK_RE.test(name)||((Number(l.unitCostCents)||0)===0&&(Number(l.discountCents)||0)>0)) && lineAmt(l)===0){
      const amt=Math.abs(Number(l.discountCents)||0)||moneyInName(name); if(/total savings|total discount/i.test(name)) savingsToAttach=Math.max(savingsToAttach,amt); else if(amt>0){const k=name.toLowerCase().replace(/[^a-z0-9]+/g,' ')+'|'+amt;if(!_savAttachSeen.has(k)){_savAttachSeen.add(k);itemSavings+=amt;}} continue;
      if(SAVINGS_JUNK_RE.test(name)) continue;
    }
    merged.push(l);
  }
  const haveDisc=merged.reduce((a:any,l:any)=>a+Number(l.discountCents?l.discountCents:0),0);const derivedSav=subOpt&&total?subOpt+taxOpt+Number(opts?.surchargeCents?opts?.surchargeCents:0)-total:0;const _savCap=((opts as any)?.savingsCents>0?(opts as any).savingsCents:((opts as any)?.totalSavingsCents>0?(opts as any).totalSavingsCents:(savingsToAttach>0?savingsToAttach:null)));if(_savCap!=null&&haveDisc>_savCap)merged.splice(0,merged.length,...capDiscountsToSavings(merged,_savCap));const attachAmt=_savCap!=null?_savCap:Math.max(itemSavings,derivedSav>0?derivedSav:0);const _attachOld=savingsToAttach||itemSavings||Number(opts?.savingsCents||Number(opts?.totalSavings)||0);
  if(attachAmt>0&&merged.length&&!merged.some((l:any)=>(Number(l.discountCents)||0)>=attachAmt+haveDisc+999999)){ const bi=merged.reduce((b:number,l:any,i:number,arr:any[])=>lineAmt(l)>lineAmt(arr[b])?i:b,0); const bl=merged[bi]; bl.discountCents=(Number(bl.discountCents)||0)+Math.max(0,attachAmt-haveDisc); if(alreadyNet||Math.abs(pricedSum+attachAmt+haveDisc-subOpt)<=Math.max(100,subOpt*0.02)||Math.abs(pricedSum+taxOpt-(total??0))<=100){ const gross=lineAmt(bl)+attachAmt; bl.totalCents=gross; bl.lineTotalCents=gross; bl.unitCostCents=Math.round(gross/(Number(bl.qty)||1)); } }
  cleaned=merged;
  if(total>0){
    const tok=(n:string)=>new Set(String(n).toLowerCase().replace(/[^a-z0-9 ]/g,' ').split(/\s+/).filter((w:string)=>w.length>2&&!['item','items','product','products','each','pack','case','box','bag','can','bottle','oz','lb','ct'].includes(w)));
    let net=cleaned.reduce((a:number,l:any)=>a+lineNet(l),0);
    const pruneFloor=Math.max(3,Math.ceil(cleaned.length*0.5)); while(net>total*1.02&&net<=total*1.6&&cleaned.length>pruneFloor){
      let idx=-1;
      for(let i=cleaned.length-1;i>0&&idx<0;i--){
        const a=lineAmt(cleaned[i]); if(a<=0) continue;
        for(let j=0;j<i;j++){
          const ti=tok(cleaned[i].name||''),tj=tok(cleaned[j].name||'');
          const inter=[...ti].filter((w:string)=>tj.has(w)).length;
          const overlap=inter/Math.max(1,Math.min(ti.size,tj.size));
        if((overlap>=0.85||(cleaned[i].barcode&&cleaned[i].barcode===cleaned[j].barcode&&overlap>=0.5))&&Math.abs(lineAmt(cleaned[i])-lineAmt(cleaned[j]))<=Math.max(2,lineAmt(cleaned[i])*0.02)){idx=i;break;}
        }
      }
      if(idx<0||net-lineAmt(cleaned[idx])<total*0.98) break;
      net-=lineNet(cleaned[idx]); cleaned.splice(idx,1);
    }
  }
  return cleaned;
}
export function supplementInvoiceLines(primary:any[],extra:any[],opts?:any){
  const base=cleanInvoiceLines(primary||[],opts).filter((l:any)=>!(Number(l.qty)===0&&/out of stock|exception|unavailable/i.test(l.name||l.description||'')));
  const priced=base.filter((l:any)=>lineAmt(l)>0).length;
  const total=Number(opts?.invoiceTotalCents)||0;
  const net=base.reduce((a:number,l:any)=>a+lineNet(l),0);
  
  const extraClean=cleanInvoiceLines(extra||[],opts); const extraPriced=extraClean.filter((l:any)=>lineAmt(l)>0).length; const extraNet=extraClean.reduce((a:number,l:any)=>a+lineNet(l),0); if(extraClean.length>=base.length+3&&extraPriced>=priced+3&&(total===0||net>=total*0.85)&&(total===0||(extraNet>=total*0.45&&extraNet<=total*1.2))) return extraClean; if(total>0&&net>=total-(opts?.taxCents??0)+(opts?.totalSavingsCents??0)-2) return base;
  const amounts=new Set(base.map((l:any)=>String(l.name||l.description||"").toLowerCase().replace(/[^a-z0-9]+/g,"")+":"+lineAmt(l)));
  const filtered=(extra||[]).filter((l:any)=>!amounts.has(String(l.name||l.description||"").toLowerCase().replace(/[^a-z0-9]+/g,"")+":"+lineAmt(l))); const _tok=(x:any)=>new Set(String(x.name||x.description||"").toLowerCase().split(/[^a-z0-9]+/).filter((t:string)=>t.length>1&&!['item','items','product','pack','case','box','bag','can','bottle','each'].includes(t)&&!/^\d+(pk|oz|lb|ct|ml|l|g|kg)$/.test(t))); const filtered2=filtered.filter((l:any)=>!base.some((x:any)=>{const A=_tok(l),B=_tok(x);const inter=[...A].filter((t)=>B.has(t)).length;return inter/Math.max(1,Math.min(A.size,B.size))>=0.5;}));
  const target=total?total-(opts?.taxCents??0)+(opts?.totalSavingsCents??0):0;let cur=net;const add:any[]=[];for(const l of filtered){const a=lineAmt(l);if(!(a>0)||!target)continue;const idx=base.findIndex((x:any)=>{const A=_tok(l),B=_tok(x);const inter=[...A].filter((t:string)=>B.has(t)).length;return inter/Math.max(1,Math.min(A.size,B.size))>=0.5});if(idx<0)continue;const old=lineNet(base[idx]);const nxt=cur-old+(a-(Number(l.discountCents)||0));if(a>old&&nxt<=target+2&&Math.abs(target-nxt)<Math.abs(target-cur)){base[idx]={...base[idx],qty:l.qty??base[idx].qty,unitCostCents:l.unitCostCents??base[idx].unitCostCents,lineTotalCents:a,totalCents:a,discountCents:l.discountCents??base[idx].discountCents};cur=nxt;}}for(const l of filtered2){const a=lineAmt(l);if(a>0&&(!target||(cur<target-2&&a<=target-cur+2))){add.push(l);cur+=a;}}return cleanInvoiceLines(supplementInvoiceLinesInner(base,add,opts),opts);
}
export function plausibleInvoiceNumber(value:any,...money:any[]){
  const v=plausibleInvoiceNumberInner(value); if(!v) return v;
  const digits=String(v).replace(/\D/g,'');
  for(const m of money.flat()){if(Number(m)>0&&digits===String(Math.round(Number(m)))) return '';}
  return v;
}
function simpleReceiptLines(text:string){
  const out:any[]=[]; let pending="";
  const junk=/^\s*(tid|terminal\s*id|mid|merchant\s*id|auth|approval|batch|trace|ref\s*(no|#)?|store|register|trans(action)?|receipt|invoice\s*(no|#)|date|time|cashier|clerk|lane|order\s*(no|#)|phone|tel)\b/i;
  for(const raw of splitMergedRowFragments(String(text||"").split(/\r?\n/))){
    const line=raw.trim().replace(/\s+/g," "); if(!line) continue;
    if(junk.test(line) && !/\b(total|subtotal|tax|balance|amount due)\b/i.test(line)){pending=/^\s*(tid|terminal\s*id|mid|merchant\s*id|auth|approval|batch|trace|ref)/i.test(line)?pending:"";continue;} if(HEADER_JUNK_RE.test(line) && !/\b(total|subtotal|tax|balance|amount due)\b/i.test(line)){pending="";continue;}
    const norm=line.replace(/(\d),(\d{2})(?=\s*[TF]?$)/,"$1.$2");
    const m=norm.match(/^(.*?)\s+(-?\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\s*[TFNA]?$/);
    const priceOnly=norm.match(/^(-?\$?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\s*[TFNA]?$/);
    let name="",amt=0;
    if(m && /[A-Za-z]{2}/.test(m[1])){name=m[1].trim();amt=Math.round(parseFloat(m[2].replace(/[$,]/g,"")+"."+m[3])*100);}
    else if(m && pending){name=pending;amt=Math.round(parseFloat(m[2].replace(/[$,]/g,"")+"."+m[3])*100);} else if(priceOnly && pending){name=pending;amt=Math.round(parseFloat(priceOnly[1].replace(/[$,]/g,"")+"."+priceOnly[2])*100);}
    else { if(/[A-Za-z]{2}/.test(line) && !/^\d+$/.test(line)) if(pending && /\b\d{6,14}\b/.test(pending)){out.push(normalizeQtyInName({name:pending.replace(/\b\d{6,14}\b/g,"").trim(),qty:1,unitCostCents:0,lineTotalCents:0,totalCents:0,discountCents:0,barcode:(pending.match(/\b\d{6,14}\b/)||[])[0]}));pending=line;}else pending=pending ? pending+" "+line : line; continue; }
    pending="";
    name=name.replace(/^\d{6,14}\s+/,"").replace(/\s+\d+\s*@\s*\$?[\d.]+$/,"").replace(/\s+(tid|terminal id)\s*[:#]?\s*\S+.*$/i,"").trim();
    let qty=1; const qm=name.match(/^(\d+)\s*(?:x|@)\s+(.+)$/i); if(qm){qty=Number(qm[1])||1;name=qm[2].trim();}
    if(amt<=0||amt>200000||!/[A-Za-z]{2}/.test(name)) continue;
    if(PAYMENT_JUNK_RE.test(name)||HEADER_JUNK_RE.test(name)||SAVINGS_JUNK_RE.test(name)||/^(subtotal|total|tax|balance|amount due|change|cash|visa|mastercard|amex|discover|tender|payment)\b/i.test(name)) continue;
    out.push(normalizeQtyInName({name,qty,unitCostCents:Math.round(amt/qty),lineTotalCents:amt,totalCents:amt,discountCents:0}));
  }
  return out;
}
export function parseOcrText(text:string,...rest:any[]){text=normalizeMoneyText(normalizeRotatedOcrText(text));
  const header:any=extractInvoiceHeader(text);
  const cleanedText=String(text||"").split(/\r?\n/).filter((l)=>!/^\s*(tid|terminal\s*id|mid|merchant\s*id|auth|approval|batch|trace)\b/i.test(l)).join("\n");
  let result:any=(parseOcrTextInner as any)(cleanedText,...rest);
  const _gc2=[Number((header as any).grandTotalCents||0),...(((header as any).candidateTotals||[]).filter((c:any)=>c?.kind==='grand').map((c:any)=>Number(c.amountCents||0)))].filter((v:number)=>v>0);const _sum2=(result.lines||[]).reduce((s:number,l:any)=>s+Math.max(0,Math.round(Number(l.qty||1)*Number(l.unitCostCents||0))-Number(l.discountCents||0)),0);const totalCents=Number((header as any).grandTotalCents||0)||(_gc2.length?_gc2[_gc2.length-1]:0)||header.totalCents||result.totalCents||0;
  const priced=(result.lines||[]).filter((l:any)=>lineAmt(l)>0).length;
  const retail=/7[\s-]?eleven|sam.s club|sams club|walmart|costco|target|kroger|cvs|walgreens|dollar/i.test(text);
  const innerSum=(result.lines||[]).reduce((s:number,l:any)=>s+lineAmt(l),0);
  const target=header.subtotalCents??(totalCents?totalCents-(header.taxCents??0)+(header.savingsCents??0):0);
  const garbage=/\b(tid|terminal id)\b/i.test(text);
  if(retail||garbage||priced<4||(target&&Math.abs(innerSum-target)>Math.max(100,target*0.1))){
    const simple=simpleReceiptLines(text); const simpleSum=simple.reduce((s:number,l:any)=>s+lineAmt(l),0);
    const innerErr=target?Math.abs(innerSum-target):Infinity; const simpleErr=target?Math.abs(simpleSum-target):Infinity;
    if(simple.length>=3 && (retail || garbage) && (!target || simpleErr<=Math.max(500,target*0.2) || simpleErr<innerErr)){if(simple.length>=priced||simpleErr<innerErr)result={...result,lines:simple};else result={...result,lines:supplementInvoiceLines(result.lines||[],simple,{invoiceTotalCents:totalCents,totalSavingsCents:header.savingsCents,taxCents:header.taxCents,subtotalCents:header.subtotalCents})};}
  }
  const opts={invoiceTotalCents:totalCents,savingsCents:header.savingsCents,totalSavingsCents:header.savingsCents,taxCents:header.taxCents,subtotalCents:header.subtotalCents};
  return {...result,lines:stripPhoneLineTotals(cleanInvoiceLines(aggregatePhoneLines(result.lines||[]),opts)),totalCents:totalCents||result.totalCents,subtotalCents:header.subtotalCents??result.subtotalCents,taxCents:header.taxCents??result.taxCents,totalSavingsCents:header.savingsCents??result.totalSavingsCents};
}

export function isGarbageInvoiceLine(l:any):boolean{ const nm=(l.description||l.name||'').trim(); if(/^(number|qty|quantity|description|item( number)?|upc|barcode)$/i.test(nm)) return true; if(/check in|damaged|out of code/i.test(nm)&&!(l.quantity??l.qty)) return true;const name=String(l?.name||l?.description||'').trim();if(!name)return false;if(/^(7[-\s]?eleven|eleven|merchandise|visa|mastercard|amex|discover|debit|credit\s+card|tender|payment|paid|items?\s+sold|rewards?|points?|amount\s+due|thank|welcome)\b/i.test(name)||/^(store|register|cashier)\s*#?\d/i.test(name))return true;if(/\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/.test(name)||/^\d+\s+.*\b(st|street|ave|avenue|rd|road|blvd|dr|drive|ln|lane|hwy|suite|ste)\b/i.test(name)||/\b[A-Za-z]+,?\s+[A-Z]{2}\s+\d{5}(-\d{4})?\b/.test(name)||/^(welcome|thank|rewards?|points?|member|fuel|gas|pump|lottery|merchandise|phone|www\.|https?:)/i.test(name))return true;const letters=(name.match(/[a-z]/gi)||[]).length;const digits=(name.match(/[0-9]/g)||[]).length;if(/^(tid|terminal|merchant|auth|approval|batch|trace|register|cashier|subtotal|grand total|total due|balance due|amount due|change due|fuel surcharge|surcharge|welcome|thank you)\b/i.test(name))return true;if(/\b(tid|terminal id|merchant id|auth code|approval code|batch no|trace no|store\s*#|register\s*#|trans(action)?\s*#|7[\s-]?eleven|welcome to|thank you for)\b/i.test(name))return true;if(/^(date|time|store|phone|invoice|order)\s*[#:]?\s*\d/i.test(name))return true;if(/^\d{1,2}[\/-]\d{1,2}([\/-]\d{2,4})?\b/.test(name))return true;if(/^\d{6,}$/.test(name.replace(/[\s-]/g,'')))return true;if(letters<3&&!l?.barcode)return true;const q=Number(l?.qty);if(q>10000||(q>=2015&&q<=2035))return true;return false;} function strongDedupeLines(lines:any[]):any[]{const out:any[]=[];const toks=(n:string)=>new Set(String(n||'').toLowerCase().replace(/[^a-z0-9 ]/g,' ').split(/\s+/).filter(w=>w.length>2&&!['item','items','product','pack','case','box','bag','can','bottle','each'].includes(w)&&!/^[0-9]+(pk|oz|lb|ct|ml|l|g|kg)$/.test(w)));const amts=(x:any)=>{const gross=Math.round(Number(x.qty||1)*Number(x.unitCostCents||0));const disc=Number(x.discountCents||0);return [gross,gross-disc,Number(x.totalCents||0),Number(x.totalCents||0)-disc].filter(v=>v>0);};for(const l of lines||[]){const dup=out.find((o:any)=>{const _bl=String(l.barcode||'').replace(/\D/g,''),_bo=String(o.barcode||'').replace(/\D/g,'');if(_bl.length>=6&&_bo.length>=6&&_bl!==_bo&&String(l.name||'').toLowerCase().replace(/[^a-z0-9]/g,'')!==String(o.name||'').toLowerCase().replace(/[^a-z0-9]/g,''))return false;if(Number(l.qty||1)!==Number(o.qty||1)&&Math.abs(Number(l.qty||1)*Number(l.unitCostCents||0)-Number(o.qty||1)*Number(o.unitCostCents||0))>1)return false;if(!amts(l).some(a=>amts(o).some(b=>Math.abs(a-b)<=1)))return false;const bc=(x:any)=>String(x.barcode||'').replace(/\D/g,'').replace(/^0+/,'');if(bc(l).length>=6&&bc(l)===bc(o))return true;const a=toks(l.name||l.description||''),b=toks(o.name||o.description||'');const inter=[...a].filter(w=>b.has(w)).length;const overlap=inter/Math.max(1,Math.min(a.size,b.size));const pc=(x:any)=>String(x.printedCode||'').trim().toLowerCase();if(pc(l)&&pc(l)===pc(o)&&overlap>=0.4)return true;if(!a.size||!b.size)return String(l.name||'').toLowerCase()===String(o.name||'').toLowerCase();return overlap>=0.75;});if(dup){dup.discountCents=Math.max(Number(dup.discountCents||0),Number(l.discountCents||0));if(!dup.barcode&&l.barcode)dup.barcode=l.barcode;continue;}out.push({...l});}return out;} export function finalizeLiveInvoice(extracted:any,raw:any):any{if(!extracted)return extracted;const _sum0=(extracted.lines||[]).filter((l:any)=>!isGarbageInvoiceLine(l)).reduce((s:number,l:any)=>s+Math.max(0,Math.round(Number(l.qty||1)*Number(l.unitCostCents||0))-Number(l.discountCents||0)),0);const _gc=[Number(raw?.grandTotalCents||0),Number(extracted.grandTotalCents||0),...[...(raw?.candidateTotals||[]),...(extracted.candidateTotals||[])].filter((c:any)=>c?.kind==='grand').map((c:any)=>Number(c.amountCents||0))].filter((v:number)=>v>0);const _grand0=_gc.length?[..._gc].reverse().find((v:number)=>v>=Math.max(..._gc)*0.5)??_gc[_gc.length-1]:0;let total0=_grand0||Number(extracted.totalCents||raw?.totalCents||0);if(total0>0&&_sum0>total0*2)total0=0;let lines=(extracted.lines||[]).map(normalizeQtyInName).filter((l:any)=>!isGarbageInvoiceLine(l));if(total0>0&&lines.length>1)lines=lines.filter((l:any)=>{const a=Math.round(Number(l.qty||1)*Number(l.unitCostCents||0))-Number(l.discountCents||0);return a<=0||_sum0>total0*1.6||a<=total0*1.02;});lines=strongDedupeLines(lines);lines=capDiscountsToSavings(lines,extracted.savingsCents??raw?.savingsCents??null);extracted.lines=lines;const net=lines.reduce((s:number,l:any)=>s+Math.round(Number(l.qty||1)*Number(l.unitCostCents||0))-Number(l.discountCents||0),0);const savLines=lines.reduce((s:number,l:any)=>s+Number(l.discountCents||0),0);const sur=Math.max(Number(extracted.surchargeCents||0),Number(raw?.surchargeCents||0));const tax=Math.max(Number(extracted.taxCents||0),Number(raw?.taxCents||0));if(sur>0)extracted.surchargeCents=sur;if(tax>0&&!extracted.taxCents)extracted.taxCents=tax;const savH=extracted.savingsCents>0?extracted.savingsCents:(raw?.savingsCents>0?raw.savingsCents:savLines);if(savH>0)extracted.savingsCents=savH;const expected=net+tax+sur;const rawTotal=_grand0||Number(raw?.totalCents||0);const cur=Number(extracted.totalCents||0);const sub=Number(extracted.subtotalCents||raw?.subtotalCents||0);if(net>0&&!(savH>savLines&&cur>0&&Math.abs(cur-(net-savH+tax+sur))<=100)){const grand=_grand0;if(grand>0&&(net===0||(grand>=net-Math.max(200,net*0.02)&&grand-expected>=-100&&grand-expected<=Math.max(2500,net*0.05)))){extracted.totalCents=grand;const extra=grand-net-tax;if(net>0&&extra>100&&sur<extra)extracted.surchargeCents=extra;}else if(savH>0&&sub>0&&cur>0&&cur<sub-savH+tax+sur-100)extracted.totalCents=sub-savH+tax+sur;else if(rawTotal>0&&Math.abs(rawTotal-expected)<=100)extracted.totalCents=rawTotal;else if(!cur||cur<net*0.5||cur===savH||(Math.abs(cur-net)<=100&&!(savH<=savLines&&savLines>0&&Math.abs(cur-(net+savLines))<=100))||(sub>0&&Math.abs(cur-sub)<=100&&Math.abs(net-sub)<=100&&!(savH<=savLines&&savLines>0)))extracted.totalCents=expected;else if((sur>0||tax>0)&&cur<expected-100&&Math.abs(cur-(expected-sur-tax))<=100)extracted.totalCents=expected;}const _sub=Math.max(extracted.subtotalCents??0,raw?.subtotalCents??0);const _sav=savH;const _hdr=_sub>0?_sub-_sav+tax+sur:0;const _ga=[raw?.grandTotalCents??0,extracted.grandTotalCents??0,...[...(raw?.candidateTotals??[]),...(extracted.candidateTotals??[])].filter((c:any)=>c.kind==='grand').map((c:any)=>c.amountCents)].filter((v:number)=>v>0);const _gp=_ga.length?(_hdr>0?_ga.reduce((b:number,v:number)=>Math.abs(v-_hdr)<Math.abs(b-_hdr)?v:b,_ga[0]):Math.max(..._ga)):0;if(_gp>0&&((extracted.totalCents??0)<_gp*0.5||(_hdr>0&&Math.abs(_gp-_hdr)<=Math.max(2500,_hdr*0.05)&&(extracted.totalCents??0)<_hdr*0.9)))extracted.totalCents=_gp;else if(_hdr>0&&((extracted.totalCents??0)<_hdr*0.5||((extracted.totalCents??0)>0&&(extracted.totalCents??0)!==_hdr&&String(_hdr).endsWith(String(extracted.totalCents)))))extracted.totalCents=_hdr;if(_grand0>0)extracted.totalCents=_grand0;extracted.candidateTotals=normalizeCandidateTotals(normalizeCandidateTotals([...(raw?.candidateTotals??[]),...(extracted.candidateTotals??[])]).map((c:any)=>((c.kind==='total'||c.kind==='grand')&&c.amountCents>0&&c.amountCents<(extracted.totalCents??0)&&String(extracted.totalCents).endsWith(String(c.amountCents)))?{...c,amountCents:extracted.totalCents,label:String(c.label||'').replace(/[\d,]+\.\d{2}/,((extracted.totalCents??0)/100).toFixed(2))}:c));return extracted;} export function resolveTotalCentsLegacy(totalCents?:number|null,expectedTotalCents?:number|null){if(expectedTotalCents!=null&&(totalCents==null||(totalCents>0&&expectedTotalCents>totalCents&&String(expectedTotalCents).endsWith(String(totalCents)))))return expectedTotalCents;return totalCents??expectedTotalCents??undefined;} export function liveTotalCents(netC: number, extracted: any, raw: any): number { if (!(netC > 0)) return netC; const sur = Math.max(extracted?.surchargeCents ?? 0, raw?.surchargeCents ?? 0); const tax = Math.max(extracted?.taxCents ?? 0, raw?.taxCents ?? 0); const sub = Math.max(extracted?.subtotalCents ?? 0, raw?.subtotalCents ?? 0); const expected = netC + sur + tax; const _gc = [Number(raw?.grandTotalCents || 0), Number(extracted?.grandTotalCents || 0), ...[...(raw?.candidateTotals || []), ...(extracted?.candidateTotals || [])].filter((c: any) => c?.kind === 'grand').map((c: any) => Number(c.amountCents || 0))].filter((v: number) => v > 0); const grand=_gc.length?[..._gc].reverse().find((v:number)=>v>=Math.max(..._gc)*0.5)??_gc[_gc.length-1]:0; if (grand > 0) return grand; for (const tot of [raw?.totalCents ?? 0, extracted?.totalCents ?? 0]) { if (tot > netC && (Math.abs(tot - expected) <= 100 || Math.abs(tot - (netC + sur)) <= 100)) return tot; } if (sur > 0 && sub > 0 && Math.abs(sub - (netC - sur)) <= 100 && tax === 0) return netC; if (sur > 0 || tax > 0) return expected; const _sav=extracted?.savingsCents??raw?.savingsCents??0;if(sub>0&&_sav>0&&(extracted?.totalCents??0)<sub-_sav+sur+tax-100)return sub-_sav+sur+tax;const _hdr=sub>0?sub-_sav+sur+tax:0;if(grand>0&&(netC<grand*0.5||(_hdr>0&&Math.abs(grand-_hdr)<=Math.max(2500,_hdr*0.05)&&netC<_hdr*0.9)))return grand;if(_hdr>0&&netC<_hdr*0.5)return _hdr;return netC; }
export function normalizeRotatedOcrText(text: string): string { if (!/noitpecxe|deviecer|ecivni|latot/i.test(text)) return text; return text.split(/\r?\n/).reverse().map((l) => [...l].reverse().join('')).join('\n'); }
export function dedupeVisionLines<T extends {name?:string;qty?:number;unitCostCents?:number;totalCents?:number;discountCents?:number;barcode?:string;printedCode?:string}>(input:T[]):T[]{
  const out:T[]=[];
  const toks=(n:string)=>new Set(n.toLowerCase().replace(/[^a-z0-9 ]/g,' ').split(/\s+/).filter(w=>w.length>2));
  for(const l of input){
    const q=Number(l.qty); if(q>=2015&&q<=2035) continue;
    const dup=out.find(o=>{
      if(l.barcode&&o.barcode&&String(l.barcode).replace(/^0+/,'')!==String(o.barcode).replace(/^0+/,'')) return false;
      if(l.printedCode&&o.printedCode&&l.printedCode!==o.printedCode) return false;
      const amt=(x:any)=>Math.round(Number(x.qty||1)*Number(x.unitCostCents||0))||Number(x.totalCents||0); const altAmt=amt(o)>0&&Math.abs(amt(o)-amt(l))<=1; const zeroVar=(amt(o)===0)!==(amt(l)===0); if(zeroVar&&Number(o.qty)!=q) return false; if(!altAmt&&!zeroVar&&(Number(o.qty)!==q||Number(o.unitCostCents||0)!==Number(l.unitCostCents||0))) return false;
      const a=toks(String(o.name||'')),b=toks(String(l.name||''));
      if(!a.size||!b.size) return String(o.name||'').toLowerCase()===String(l.name||'').toLowerCase();
      const inter=[...a].filter(w=>b.has(w)).length;
      return zeroVar?namesMatch(String(o.name||''),String(l.name||'')):altAmt?inter>=Math.max(1,Math.ceil(Math.min(a.size,b.size)*0.6)):(inter===Math.min(a.size,b.size)&&Math.abs(a.size-b.size)<=1);
    });
    if(dup){ if((!dup.unitCostCents&&!(dup.totalCents||0))&&(l.unitCostCents||l.totalCents)){ const idx=out.indexOf(dup); out[idx]={...l,barcode:(l as any).barcode||(dup as any).barcode,printedCode:(l as any).printedCode||(dup as any).printedCode,itemCode:(l as any).itemCode||(dup as any).itemCode,discountCents:Math.max(Number(dup.discountCents||0),Number(l.discountCents||0))} as T; } else { dup.discountCents=Math.max(Number(dup.discountCents||0),Number(l.discountCents||0)); if(!(dup as any).barcode&&(l as any).barcode)(dup as any).barcode=(l as any).barcode; if(!(dup as any).itemCode&&(l as any).itemCode)(dup as any).itemCode=(l as any).itemCode; } continue; }
    out.push({...l});
  }
  return out;
}
// Live candidate repair: fallback re-parse and net overrides can reintroduce// comma-truncated values (TOTAL 1,157.79 -> 779, subtotal -> $96 line net),// ignore a raw GRAND TOTAL, and surface qty-0 / barcode-only lines.
export function repairLiveCandidate(extracted: any, raw: any, rawTexts: string[] = []): any {  if (!extracted) return extracted;  const out: any = mergeInvoiceHeader({ ...extracted }, raw ?? {});  const all = normalizeCandidateTotals([...(raw?.candidateTotals ?? []), ...(out.candidateTotals ?? [])]);  out.candidateTotals = all.filter((c: any) => !all.some((x: any) => x.kind === c.kind && Number(x.amountCents) > Number(c.amountCents) && String(x.amountCents).endsWith(String(c.amountCents)))); const cand=(k:string)=>Math.max(0,...out.candidateTotals.filter((c:any)=>c.kind===k||(k==='surcharge'&&/fuel|surcharge/i.test(String(c.label||'')))).map((c:any)=>Number(c.amountCents)||0)); const candGrand=cand('grand_total')||cand('grand')||cand('total'); if(candGrand&&(!out.totalCents||(candGrand>out.totalCents&&String(candGrand).endsWith(String(out.totalCents))))) out.totalCents=candGrand; if(cand('surcharge')) out.surchargeCents=cand('surcharge'); if(cand('tax')&&!out.taxCents) out.taxCents=cand('tax');  const rawGrand = Number(raw?.grandTotalCents ?? 0) || 0;  const hdrRaw = rawGrand || Number(raw?.totalCents ?? 0) || 0; const hdr = candGrand&&hdrRaw&&candGrand>hdrRaw&&String(candGrand).endsWith(String(hdrRaw))?candGrand:hdrRaw;  const sub = Number(raw?.subtotalCents ?? 0) || 0;  const tax = Number(raw?.taxCents ?? out.taxCents ?? 0) || 0;  const sav = Number(raw?.savingsCents ?? out.savingsCents ?? 0) || 0;  const coherent = hdr > 0 && (sub <= 0 || sub >= hdr * 0.5 || Math.abs(sub - sav + tax - hdr) <= Math.max(2500, hdr * 0.05));
  if (coherent) {    const tot = Number(out.totalCents ?? 0) || 0;    const truncated = tot > 0 && hdr > tot * 1.5 && String(hdr).endsWith(String(tot));    if (!tot || truncated || tot < hdr * 0.5 || (rawGrand > 0 && tot < rawGrand * 0.98 && Math.abs(tot - rawGrand) > 100)) out.totalCents = hdr;    if (rawGrand > 0) out.grandTotalCents = Math.max(rawGrand, hdr===candGrand?hdr:0);    const osub = Number(out.subtotalCents ?? 0) || 0;    if (sub > 0 && (!osub || osub < sub * 0.5 || (sub > osub * 1.5 && String(sub).endsWith(String(osub))))) out.subtotalCents = sub;  }  const rawLines = rawTexts.flatMap((t) => String(t ?? '').split(/\r?\n/));  const nameFromRaw = (barcode: string): string => {    if (!barcode) return '';    const digits = barcode.replace(/\D/g, '');    for (let i = 0; i < rawLines.length; i++) {      const line = rawLines[i];      if (!digits || !line.replace(/\D/g, '').includes(digits)) continue;      const words = line.replace(barcode, ' ').replace(/\$?[\d,]+\.\d{2}/g, ' ').replace(/\b\d+\b/g, ' ').replace(/[^A-Za-z&'./ -]/g, ' ').replace(/\s+/g, ' ').trim();      if (/[A-Za-z]{3}/.test(words) && !/^(total|subtotal|tax|invoice|date)$/i.test(words)) return words;      const prev = (rawLines[i - 1] ?? '').trim();      if (/[A-Za-z]{3}/.test(prev) && !/(total|subtotal|tax|invoice|supplier|date|qty|price|amount)/i.test(prev)) return prev.replace(/\$?[\d,]+\.\d{2}/g, ' ').replace(/\s+/g, ' ').trim();    }    return '';  };
  if (Array.isArray(out.lines)) {    const named = new Map<string, string>();    for (const l of out.lines) { const b = String(l?.barcode ?? '').replace(/\D/g, ''); const n = String(l?.name ?? '').trim(); if (b && /[A-Za-z]{3}/.test(n)) named.set(b, n); }    out.lines = out.lines.map((l: any) => {      const line = { ...l };      const barcode = String(line.barcode ?? '').trim();      let name = String(line.name ?? '').trim();      if (barcode && name.startsWith(barcode)) name = name.slice(barcode.length).trim();      if (!/[A-Za-z]{3}/.test(name)) name = named.get(barcode.replace(/\D/g, '')) || nameFromRaw(barcode) || name;      if (name) line.name = name;      const qty = Number(line.qty ?? 0) || 0;      const unit = Number(line.unitCostCents ?? 0) || 0;      const total = Number(line.totalCents ?? 0) || 0;      if (qty <= 0 && (total > 0 || unit > 0)) {        line.qty = unit > 0 && total > 0 ? Math.max(1, Math.round(total / unit)) : 1;        if (!unit && total > 0) line.unitCostCents = Math.round(total / line.qty);      }      return line;    });  }  return out;
}
export function resolveTotalCents(totalCents?:number|null,expectedTotalCents?:number|null,header?:any):number|undefined{const total=Number(totalCents??0)||undefined;const sub=Number(header?.subtotalCents??0)||0;const sav=Number(header?.savingsCents??0)||0;const tax=Number(header?.taxCents??0)||0;const sur=Number(header?.surchargeCents??0)||Number(((header?.candidateTotals??[]).find((c:any)=>/surcharge|fuel/i.test(String(c?.kind??"")+" "+String(c?.label??"")))?.amountCents)??0)||0;const lineNet=Number(header?.lineNetCents??0)||(Array.isArray(header?.lines)?header.lines.reduce((a:number,l:any)=>a+Math.max(0,Math.round(Number(l?.qty??l?.quantity??1)*Number(l?.unitCostCents??l?.unit_cost_cents??l?.costCents??0))-Number(l?.discountCents??0)),0):0);const post=sav>0&&lineNet>0&&(Math.abs(lineNet-(sub+sav))<=Math.max(100,sub*0.02)||Math.abs(lineNet-sub)<=Math.max(100,sub*0.02));let derived=sub>0?(post?sub+tax+sur:sub-sav+tax+sur):0; while(derived>0&&lineNet>derived*1.6&&Math.abs(derived+100000-lineNet)<Math.abs(derived-lineNet))derived+=100000;const cand=[expectedTotalCents,header?.expectedTotalCents,header?.grandTotalCents,...((header?.candidateTotals??[]).filter((c:any)=>/grand|total/i.test(String(c?.kind??"")+" "+String(c?.label??""))).map((c:any)=>c?.amountCents))].map((v:any)=>Number(v??0)).filter((v:number)=>v>0);if(total){const suf=[...cand,derived].filter(v=>v>total&&String(v).endsWith(String(total)));if(suf.length)return suf[0];if(sur>0&&derived===total+sur)return derived;if(cand[0]&&total<cand[0]*0.5)return cand[0];if(derived>0&&total<derived*0.5)return derived;return total;}return cand[0]??(derived>0?derived:undefined);} export function splitMergedRowFragments(rows:string[]):string[]{const out:string[]=[];for(const raw of rows||[]){const row=String(raw||"").replace(/\s+/g," ").trim();if(!row)continue;const toks=row.split(" ");const parts:string[]=[];let cur:string[]=[];for(let i=0;i<toks.length;i++){const tok=toks[i];cur.push(tok);const next=toks[i+1];if(!next||!/[A-Za-z]/.test(next))continue;const isCode=/^\d{6,14}$/.test(tok);const isMoney=/^-?\d{1,3}(,\d{3})*\.\d{2}$/.test(tok)||/^-?\d+\.\d{2}$/.test(tok);const isFlag=/^[TF]$/.test(tok)&&cur.length>1&&/^-?\d+\.\d{2}$/.test(cur[cur.length-2]);const descBefore=cur.slice(0,-1).some((t:string)=>/[A-Za-z]{2,}/.test(t));const rest=toks.slice(i+1).join(" ");if(((isCode&&descBefore&&(parts.length>0||/\b\d{6,14}\b/.test(rest)))||((isMoney||isFlag)&&(/\b\d{6,14}\b/.test(rest)||/\d+\.\d{2}/.test(rest))))&&/[A-Za-z]{2,}/.test(rest)&&!/^(total|subtotal|tax|savings|discount|date|invoice|store|phone|inst\s+sv)\b/i.test(rest)&&!/^(invoice|order|date|store|phone)\b/i.test(cur.join(" "))){parts.push(cur.join(" "));cur=[];}}if(cur.length)parts.push(cur.join(" "));const seen=new Set<string>();for(const p of parts){const k=p.toUpperCase().replace(/[^A-Z0-9]+/g," ").trim();if(parts.length>1&&seen.has(k))continue;seen.add(k);out.push(p);}}return out;} function expandMergedLines(lines:any[]):any[]{const out:any[]=[];for(const l of lines||[]){const name=String(l?.name||l?.description||"");const parts=splitMergedRowFragments([name]).filter((p:string)=>p.replace(/[^A-Za-z]/g,"").length>=3);if(parts.length<2||parts.slice(0,-1).some((p:string)=>!/\d{6,14}$/.test(p))||name!==name.toUpperCase()||/inst\s*sv|savings|discount/i.test(name)){out.push(l);continue;}const seen=new Set<string>();parts.forEach((p:string,idx:number)=>{const k=p.toUpperCase().replace(/[^A-Z0-9]+/g," ").trim();if(seen.has(k))return;seen.add(k);const code=(p.match(/\b\d{6,14}\b/)||[])[0];const cleanName=p.replace(/\b\d{6,14}\b/g,"").replace(/\s+/g," ").trim();if(cleanName.replace(/[^A-Za-z]/g,"").length<3)return;const last=idx===parts.length-1;out.push({...l,name:cleanName,barcode:code||(last?l.barcode:undefined),qty:last?(l.qty||1):1,unitCostCents:last?l.unitCostCents:0,totalCents:last?l.totalCents:0,lineTotalCents:last?l.lineTotalCents:0,discountCents:last?l.discountCents:0});});}return out;}

// Final row selection: a merged candidate built from every reader can balloon
// (live: visionRows=19 but merged=175 variants of the same items) and win on
// sheer count, then collapse to a few garbled duplicates. Never let merged
// replace the best single reader when it is far larger than that reader.
export function selectFinalLines<T extends {name?:string;qty?:number;unitCostCents?:number;totalCents?:number;discountCents?:number}>(best:T[],merged:T[],totalCents=0):T[]{
  const b=cleanInvoiceLines(best as any) as T[], m=cleanInvoiceLines(merged as any) as T[];
  if(!m.length) return b; if(!b.length) return m;
  const netOf=(xs:any[])=>xs.reduce((a,l)=>a+Math.max(0,(l.totalCents??l.qty*l.unitCostCents)-(l.discountCents??0)),0);
  const nb=netOf(b as any), nm=netOf(m as any);
  // Live 51f924b: United best=13 lines/$248 vs $3586 subtotal, Sam 14 vs 18 items,
  // 7-Eleven 3 header fragments. The merged strip set was discarded by a <=60 cap
  // and an 85%-of-total gate, falling back to a single strip. Prefer the merged
  // set whenever it is fuller and its net is closer to the invoice total (or,
  // with no total, materially fuller with more priced value). Live 4a8c30b:
  // United collapsed to 3 garbage rows whose net matched the total, Sam
  // stayed 14 vs a fuller 18, 7-Eleven 2 -- balloon guards must never
  // protect a tiny collapsed best set, and a materially fuller
  // non-balloon merged set wins even when its net is not the closest.).
  const priced=(xs:any[])=>xs.filter(l=>Math.max(0,(l.totalCents??l.qty*l.unitCostCents)-(l.discountCents??0))>0).length; const pb=priced(b as any),pm=priced(m as any); if(m.length>=b.length+3&&m.length<=80&&pm>=pb+3&&(totalCents===0||(nm>=totalCents*0.45&&nm<=totalCents*1.35))&&lineSetScore(m as any,totalCents)>=lineSetScore(b as any,totalCents)-320) return m; if(b.length<=3&&m.length>=8&&pm>=6&&(totalCents===0||(nm>=totalCents*0.35&&nm<=totalCents*1.8))) return m; if(b.length>=8&&totalCents>0&&nb>=totalCents*0.85&&nb<=totalCents*1.15&&m.length>b.length*2) return b;
  if(b.length>=8&&totalCents>0&&nm>totalCents*1.25&&nb>=totalCents*0.6) return b;
  if(totalCents>0){
    if(m.length>b.length&&nm>nb&&nm<=totalCents*1.25&&Math.abs(totalCents-nm)<Math.abs(totalCents-nb)) return m;
    if(nb<totalCents*0.5&&m.length>=b.length*1.5&&nm>nb) return m;
  } else if(m.length>=Math.max(8,b.length*1.5)&&nm>=nb) return m;
  if(b.length>=8&&m.length<b.length*0.6) return b;
  if(m.length>=b.length+3&&m.length<=60&&(b.length<8||m.length<=b.length*2)&&(totalCents===0||nm<=totalCents*1.6)&&lineSetScore(m as any,totalCents)>=lineSetScore(b as any,totalCents)-160) return m;
  return lineSetScore(m as any,totalCents)>lineSetScore(b as any,totalCents)?m:b;
}
