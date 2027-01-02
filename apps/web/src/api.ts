import { resolveProductFromList } from './productMatch';
/**
 * Typed fetch client for the VSR Inventory backend (apps/api).
 *
 * Every API call in the UI goes through this module — components never call
 * fetch() directly. The backend base URL comes from VITE_API_URL and
 * defaults to http://localhost:4000 for local development.
 *
 * ADAPTER NOTE: the backend speaks snake_case DB rows (cost_cents,
 * on_hand, par_qty, store_id, …) and the UI speaks camelCase. All mapping
 * lives here, in one place. Backend contract (verified against
 * apps/api/src/routes/*):
 *   GET  /api/products[?storeId=]            catalog, per-store on-hand when storeId given
 *   POST /api/products/restock-all           { storeId? } -> { storeId, restockedCount, products }
 *   POST /api/movements                      { storeId, productId, type, qty, costCents?, note? }
 *   POST /api/movements/cycle-counts         { storeId, productId, countedQty, expectedQty? }
 *   GET  /api/dashboard/summary[?storeId=]   totals + low stock + recent movements
 *   GET  /api/commander/price-book           { source, count, items: [{ upc, name, category, costCents, priceCents, active }] }
 *   POST /api/commander/price-book/import    { storeId? } -> { added, addedCount, updated, skipped, skippedCount }
 *   POST /api/commander/transactions         Commander-style sale ingest (de-dupe by transactionId)
 *   POST /api/invoices/scan                  { storeId, imageBase64? } -> draft (never auto-posts)
 *   GET  /api/invoices/sample[?storeId=]     Core-Mark sample invoice as a draft
 *   POST /api/invoices/:id/confirm           { lineIds } -> confirmed lines post Receive movements
 *   GET  /api/stores                         [{ id, code, name, city, state, address, is_home, … }]
 *   PATCH /api/stores/:id                    name/city/state/address/is_home only
 *   POST /api/stores/:id/rollout             { margins[] | defaultMarginPct } — per-product margins
 *
 * The backend has no per-product location / supplier / reorder-point
 * columns yet, so those UI fields map to '' / 0 until the schema grows
 * them. The live Commander POS feed is SIMULATED in the backend
 * (see CommanderPull). Nothing here claims a real Verifone connection.
 */

export const API_BASE_URL: string =
  import.meta.env.VITE_API_URL ?? 'http://localhost:4000';

/* ------------------------------------------------------------------ types */

export interface Product {
  id: string;
  sku: string;
  name: string;
  barcode: string;
  onHand: number;
  par: number;
  reorderPoint: number;
  cost: number;
  price: number;
  location: string;
  supplier: string;
  storeId: string;
  /** True when the product still needs cost / supplier / reorder / par / location filled in. */
  needsSetup?: boolean;
}

export interface Store {
  id: string;
  name: string;
  address?: string;
  city?: string;
  /** Verifone Commander model/version, when known. */
  commanderModel?: string;
  /** Pricing % applied to cost (markup % by default; gross-margin % when pricingMethod is gross_margin) to preview the selling price. */
  marginPct: number;
  pricingMethod: "markup" | "gross_margin";
  pricingPct: number;
  code?: string | null;
  status: 'live' | 'pilot' | 'rollout' | 'planned';
}

export type MovementType = 'sale' | 'receive' | 'adjustment' | 'count' | 'return';

export interface Movement {
  id: string;
  type: MovementType;
  barcode: string;
  productName: string;
  qty: number;
  /** Signed quantity change: sales are negative, receives positive. */
  delta: number;
  cost: number;
  price: number;
  reason?: string;
  storeId: string;
  createdAt: string;
}

export type PriceBookStatus = 'new' | 'duplicate' | 'inactive';

export interface PriceBookItem {
  barcode: string;
  name: string;
  price: number;
  cost: number;
  status: PriceBookStatus;
  /** Existing product id when status is duplicate / inactive. */
  existingProductId?: string;
  department?: string;
}

export interface ImportReport {
  added: number;
  updated: number;
  skipped: number;
  needsSetup: PriceBookItem[];
}

export interface InvoiceLine {
  discountCents?:number; missingPrice?:boolean; printedCode?:string;
  id: string;
  barcode: string;
  description: string;
  qty: number;
  cost: number;
  supplier: string;
  /** Product matched in the catalog, if any. */
  matchedProductId?: string;
  matchedProductName?: string;
  confirmed: boolean;
}

export interface Reconciliation {
  expectedTotalCents: number | null;
  linesTotalCents: number;
  expectedUnits: number | null;
  linesUnits: number;
  matches: boolean;
}

export interface InvoiceDraft { debug?: any;
  id: string;
  supplier: string;
  invoiceNumber?: string;
  invoiceDate?: string;
  subtotalCents?: number;
  savingsCents?: number;
  taxCents?: number;
  surchargeCents?: number;
  totalCents?: number;
  lines: InvoiceLine[];
  createdAt: string;
  reconciliation?: Reconciliation;
  /** Accuracy warnings to review before confirming (v0.4.0). */
  warnings?: string[];
  /** Which reader produced the draft: 'openai' | 'vision' | 'phone'. */
  reader?: string;
  /** The exact text the winning reader read from the photo. */
  rawText?: string;
}

export interface OverviewTotals {
  totalUnits: number;
  totalCostValue: number;
  totalRetailValue: number;
  lowStockCount: number;
  outOfStockCount: number;
  notStockedCount: number;
}

export interface SaleResult {
  product: Product;
  transactionTotal: number;
}

/* ------------------------------------------------------- backend row types */

interface ProductRow {
  id: string;
  barcode: string;
  name: string;
  category?: string | null;
  cost_cents: number;
  price_cents: number;
  margin_pct?: number | string | null;
  par_qty?: number | null;
  on_hand?: number | null;
}

interface StoreRow {
  id: string;
  code: string;
  name: string;
  city?: string | null;
  state?: string | null;
  address?: string | null;
  is_home?: boolean | null;
  /** Most common per-product pricing % at this store (NUMERIC comes back as a string). */
  margin_pct?: number | string | null;
  pricing_method?: string | null;
  pricing_pct?: number | string | null;
}

interface MovementRow {
  id: string;
  store_id: string;
  product_id: string;
  type: string;
  qty_delta: number;
  cost_cents?: number | null;
  note?: string | null;
  created_at: string;
}

interface CommanderPriceBookRow {
  upc: string;
  name: string;
  category: string;
  costCents: number;
  priceCents: number;
  active: boolean;
}

/* -------------------------------------------------------------- plumbing */

/* Login session token (v0.3.0). Stored in localStorage; sent as a
   Bearer token on every API call. A 401 from any call clears it and
   notifies the app shell, which returns to the login screen. */
const TOKEN_KEY = 'vsr_token';
let unauthorizedHandler: (() => void) | null = null;

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Private-mode storage failure: the session just won't persist.
  }
}

export function onUnauthorized(handler: () => void): void {
  unauthorizedHandler = handler;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const res = await fetch(`${API_BASE_URL}${path}`, {
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = (await res.json()) as { message?: string; error?: string; details?: string };
      detail = body.message ?? (body.details ? (body.error ?? detail) + ": " + body.details : body.error) ?? detail;
    } catch {
      // Keep the HTTP status text when the body is not JSON.
    }
    if (res.status === 401 && token) {
      setToken(null);
      unauthorizedHandler?.();
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

const centsToDollars = (cents: number | null | undefined): number =>
  Math.round(((cents ?? 0) as number)) / 100;

function mapProduct(row: ProductRow, storeId: string): Product {
  return {
    id: row.id,
    sku: row.barcode,
    name: row.name,
    barcode: row.barcode,
    onHand: row.on_hand ?? 0,
    par: row.par_qty ?? 0,
    reorderPoint: 0, // not a backend column yet; see header note
    cost: centsToDollars(row.cost_cents),
    price: centsToDollars(row.price_cents),
    location: '',
    supplier: '',
    storeId,
    needsSetup: (row.cost_cents ?? 0) === 0,
  };
}

function mapStore(row: StoreRow): Store {
  return {
    id: row.id,
    name: row.name,
    address: row.address ?? undefined,
    city: row.city ?? undefined,
    // The backend returns the store's most common per-product pricing %;
    // fall back to 30 only when the store carries nothing yet.
    marginPct: row.margin_pct != null ? Number(row.margin_pct) : 30,
    pricingMethod: row.pricing_method === "gross_margin" ? "gross_margin" : "markup",
    pricingPct: row.pricing_pct != null ? Number(row.pricing_pct) : row.margin_pct != null ? Number(row.margin_pct) : 30,
    code: row.code,
    status: row.is_home ? 'pilot' : 'planned',
  };
}

function mapMovementType(type: string): MovementType {
  if (type === 'sale') return 'sale';
  if (type === 'receive') return 'receive';
  if (type === 'return') return 'return';
  if (type === 'count-correction') return 'count';
  return 'adjustment';
}

function mapMovement(
  row: MovementRow,
  productsById: Map<string, ProductRow>,
): Movement {
  const p = productsById.get(row.product_id);
  return {
    id: row.id,
    type: mapMovementType(row.type),
    barcode: p?.barcode ?? '',
    productName: p?.name ?? '',
    qty: Math.abs(row.qty_delta),
    delta: row.qty_delta,
    cost: centsToDollars(row.cost_cents),
    price: p ? centsToDollars(p.price_cents) : 0,
    reason: row.note ?? undefined,
    storeId: row.store_id,
    createdAt: row.created_at,
  };
}

let selectedStoreId='';
export const selectStore=(id:string)=>{selectedStoreId=id;};
export const activeStore=()=>selectedStoreId;
async function defaultStoreId(provided?: string): Promise<string> {
  if (provided) return provided;
  if(selectedStoreId)return selectedStoreId;
  const stores = await getStores();
  if (stores.length === 0) throw new Error('No stores configured — run the seed first.');
  return stores[0].id;
}

export async function resolveProduct(
  barcode: string,
  storeId?: string,
): Promise<{ product: Product; storeId: string }> {
  const sid = await defaultStoreId(storeId);
  const products = await getProducts(sid);
  const { product, suggestions } = resolveProductFromList(products, barcode);
  if (!product) {
    throw new Error(
      suggestions.length
        ? `No exact match for "${barcode}" - did you mean: ${suggestions.map((x) => x.name).join(', ')}? Pick one by its exact name or scan the barcode.`
        : `No product matching "${barcode}". Type part of the name or scan the barcode.`,
    );
  }
  return { product, storeId: sid };
}

/* --------------------------------------------------------------- products */

/**
 * Products stocked at one store, with that store's on-hand and par.
 * With no store given, the first store (home store) is used: the
 * catalog-only endpoint has no on-hand/par columns, so calling it here
 * used to render every product at 0 on hand with par 0 on the Overview.
 */
export async function getProducts(storeId?: string): Promise<Product[]> {
  const sid = await defaultStoreId(storeId);
  const rows = await request<ProductRow[]>(`/api/products?storeId=${encodeURIComponent(sid)}`);
  return rows.map((r) => mapProduct(r, sid));
}

/** The whole catalog, no per-store stock figures (for matching/classification). */
export async function getCatalog(): Promise<Product[]> {
  const rows = await request<ProductRow[]>('/api/products');
  return rows.map((r) => mapProduct(r, ''));
}

/** Add a new product and stock it at the home store (or the given store). */
export async function createProduct(input: {
  barcode: string;
  name: string;
  category?: string;
  cost: number;
  price?: number;
  marginPct?: number;
  par?: number;
  storeId?: string;
}): Promise<Product> {
  const row = await request<ProductRow & { store_id?: string }>('/api/products', {
    method: 'POST',
    body: JSON.stringify({
      barcode: input.barcode,
      name: input.name,
      category: input.category,
      costCents: Math.round(input.cost * 100),
      priceCents: input.price !== undefined ? Math.round(input.price * 100) : undefined,
      marginPct: input.marginPct,
      parQty: input.par ?? 0,
      storeId: input.storeId,
    }),
  });
  return mapProduct(row, input.storeId ?? '');
}

export async function getProductByBarcode(
  barcode: string,
  storeId?: string,
): Promise<Product> {
  const { product } = await resolveProduct(barcode, storeId);
  return product;
}

export async function getOverviewTotals(storeId?: string): Promise<OverviewTotals> {
  const q = `?storeId=${encodeURIComponent(await defaultStoreId(storeId))}`;
  const s = await request<{
    total_units: number;
    inventory_value_cost_cents: number;
    inventory_value_retail_cents: number;
    low_stock_products: number;
    out_of_stock_products: number;
    not_stocked_products?: number;
  }>(`/api/dashboard/summary${q}`);
  return {
    totalUnits: s.total_units,
    totalCostValue: centsToDollars(s.inventory_value_cost_cents),
    totalRetailValue: centsToDollars(s.inventory_value_retail_cents),
    lowStockCount: s.low_stock_products,
    outOfStockCount: s.out_of_stock_products,
    notStockedCount: s.not_stocked_products ?? 0,
  };
}

/** Restock every product to its par level. Returns the refreshed product list. */
export async function restockAllToPar(storeId?: string): Promise<Product[]> {
  const sid = await defaultStoreId(storeId);
  const res = await request<{ products: ProductRow[] }>('/api/products/restock-all', {
    method: 'POST',
    body: JSON.stringify({ storeId: sid }),
  });
  return res.products.map((r) => mapProduct(r, sid));
}

/* ------------------------------------------------------------------ sales */

export async function postBasket(lines: {productId:string;qty:number}[], transactionId:string, storeId?:string):Promise<{duplicate:boolean;totalCents:number;discountCents:number}> {
  const sid=await defaultStoreId(storeId);
  return request('/api/checkout',{method:'POST',body:JSON.stringify({storeId:sid,transactionId,lines})});
}

export async function postSale(input: {
  barcode: string;
  qty: number;
  storeId?: string;
  /** Optional note, e.g. the deal that discounted this sale. */
  note?: string;
  transactionId?: string;
}): Promise<SaleResult> {
  const { product, storeId } = await resolveProduct(input.barcode, input.storeId);
  const res=await postBasket([{productId:product.id,qty:input.qty}],input.transactionId ?? crypto.randomUUID(),storeId);
  return {product:{...product,onHand:product.onHand-input.qty},transactionTotal:res.totalCents/100};
}

/* ---------------------------------------------------------------- receive */

export async function postReceive(input: {
  barcode: string;
  qty: number;
  cost?: number;
  supplier?: string;
  storeId?: string;
}): Promise<Movement> {
  const { product, storeId } = await resolveProduct(input.barcode, input.storeId);
  const res = await request<{ movement: MovementRow; onHand: number }>('/api/movements', {
    method: 'POST',
    body: JSON.stringify({
      storeId,
      productId: product.id,
      type: 'receive',
      qty: input.qty,
      costCents:
        input.cost !== undefined ? Math.round(input.cost * 100) : Math.round(product.cost * 100),
      note: input.supplier ? `Receive — ${input.supplier}` : 'Receive',
    }),
  });
  const productsById = new Map([[product.id, { ...product, cost_cents: Math.round(product.cost * 100), price_cents: Math.round(product.price * 100) } as ProductRow]]);
  return mapMovement(res.movement, productsById);
}

/* ------------------------------------------------------- commander pull */

export async function pullPriceBook(): Promise<PriceBookItem[]> {
  const { items } = await request<{ items: CommanderPriceBookRow[] }>(
    '/api/commander/price-book',
  );
  // Classify against the live catalog: the backend pull itself is unclassified.
  // Use the full catalog, not one store's stocked list, or unstocked
  // catalog products would be misclassified as "new".
  const catalog = await getCatalog();
  const known = new Set(catalog.map((p) => p.barcode));
  return items.map((it) => ({
    barcode: it.upc,
    name: it.name,
    price: centsToDollars(it.priceCents),
    cost: centsToDollars(it.costCents),
    status: !it.active ? 'inactive' : known.has(it.upc) ? 'duplicate' : 'new',
    department: it.category,
  }));
}

export async function importPriceBook(
  _items: PriceBookItem[],
  storeId?: string,
): Promise<ImportReport> {
  // The backend re-pulls the Commander price book itself and imports
  // add-new-only, so the caller's preview list is not re-sent.
  const sid = storeId ? await defaultStoreId(storeId) : undefined;
  const res = await request<{
    added: CommanderPriceBookRow[];
    addedCount: number;
    updated: number;
    skipped: { upc: string; name: string; classification: string }[];
    skippedCount: number;
  }>('/api/commander/price-book/import', {
    method: 'POST',
    body: JSON.stringify(sid ? { storeId: sid } : {}),
  });
  return {
    added: res.addedCount,
    updated: res.updated,
    skipped: res.skippedCount,
    needsSetup: res.added.map((it) => ({
      barcode: it.upc,
      name: it.name,
      price: centsToDollars(it.priceCents),
      cost: centsToDollars(it.costCents),
      status: 'new' as PriceBookStatus,
      department: it.category,
    })),
  };
}

/* ------------------------------------------------------------ invoice scan */

export async function savedDrafts(){
  const sid=await defaultStoreId();
  return (await request<{id:string;supplier:string;status:string;created_at:string}[]>('/api/invoices?storeId='+encodeURIComponent(sid))).filter(d=>d.status==='draft');
}
export async function reopenDraft(id:string){
  return mapInvoiceDraft(await request<InvoiceDraftRow>('/api/invoices/'+encodeURIComponent(id)));
}
interface InvoiceDraftRow {
  invoiceDate?: string;
  subtotalCents?: number;
  savingsCents?: number;
  totalCents?: number;
  taxCents?: number;
  surchargeCents?: number;
  id: string;
  supplier: string;
  invoiceNumber?: string;
  invoice_number?: string;
  status?: string;
  created_at?: string;
  reconciliation?: Reconciliation;
  warnings?: string[];
  reader?: string;
  rawText?: string;
  lines: {
    id: string;
    name: string;
    barcode?: string | null;
    qty: number;
    unitCostCents?: number;
    unit_cost_cents?: number;
    discountCents?:number; missingPrice?:boolean; printedCode?:string;
    status?: string;
    productId?: string | null;
    product_id?: string | null;
    confirmed?: boolean;
  }[];
}

function mapInvoiceDraft(row: InvoiceDraftRow): InvoiceDraft {
  return {
    invoiceDate: row.invoiceDate,
    debug: (row as any).debug,
    subtotalCents: row.subtotalCents ?? undefined,
    savingsCents: row.savingsCents ?? (row as any).debug?.rawHeader?.savingsCents ?? undefined,
    totalCents: resolveDisplayTotal(row, row.reconciliation),
    taxCents: row.taxCents ?? undefined,
    surchargeCents: row.surchargeCents ?? undefined,
    id: row.id,
    supplier: row.supplier,
    invoiceNumber: row.invoiceNumber ?? row.invoice_number,
    lines: row.lines.map((l) => ({
      id: l.id,
      barcode: l.barcode ?? '',
      description: l.name, discountCents:l.discountCents, missingPrice:l.missingPrice, printedCode:l.printedCode,
      qty: l.qty,
      cost: centsToDollars(l.unitCostCents ?? l.unit_cost_cents),
      supplier: row.supplier,
      matchedProductId: l.productId ?? l.product_id ?? undefined,
      matchedProductName: l.status === 'matched' ? l.name : undefined,
      confirmed: l.confirmed ?? false,
    })),
    createdAt: row.created_at ?? '',
    reconciliation: row.reconciliation,
    warnings: row.warnings,
    reader: row.reader,
    rawText: row.rawText,
  };
}

function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('Could not read the invoice file.'));
    reader.readAsDataURL(file);
  });
}

/**
 * Scan a photo into a draft. `image` must be the CLEANED image the browser
 * already made for the phone reader (a PNG from the canvas) — never the
 * original file. An iPhone photo is HEIC, which Google Vision cannot read:
 * sending the original file made Vision fail on every phone photo and the
 * server silently fell back to the phone reader's garbage (v0.1.12).
 * The canvas re-encodes any format to PNG, so the server always gets an
 * image Vision can open, and the cleaned image is downscaled (max 1600px
 * wide, v0.1.13 — the old 2400px cap crossed the API's body limit) so the
 * request stays well under the API's body limit.
 */
export async function scanInvoice(
  image: Blob | null,
  storeId?: string,
  ocrText?: string,
  ocrRows?: string[],
): Promise<InvoiceDraft> {
  const sid = await defaultStoreId(storeId);
  const imageBase64 = image ? await fileToBase64(image) : undefined; const imageStripsBase64 = image ? await imageStripsForVision(image) : undefined;
  const row = await request<InvoiceDraftRow>('/api/invoices/scan', {
    method: 'POST',
    body: JSON.stringify({ storeId: sid, imageBase64, imageStripsBase64, ocrText, ocrRows }),
  });
  return mapInvoiceDraft(row);
}

/** Type invoice lines in by hand (fallback when OCR cannot read a photo). */
export async function createManualInvoice(
  supplier: string,
  invoiceNumber: string,
  lines: { name: string; barcode?: string; qty: number; unitCostCents: number }[],
  storeId?: string,
  header?: Pick<InvoiceDraft,'invoiceDate'|'subtotalCents'|'totalCents'>,
): Promise<InvoiceDraft> {
  const sid = await defaultStoreId(storeId);
  const row = await request<InvoiceDraftRow>('/api/invoices/manual', {
    method: 'POST',
    body: JSON.stringify({ ...header, storeId: sid, supplier, invoiceNumber, lines }),
  });
  return mapInvoiceDraft(row);
}

/** Create a draft from invoice text pasted by the user (e.g. iPhone Live Text). */
export async function scanInvoiceText(
  text: string,
  storeId?: string,
): Promise<InvoiceDraft> {
  const sid = await defaultStoreId(storeId);
  const row = await request<InvoiceDraftRow>('/api/invoices/text', {
    method: 'POST',
    body: JSON.stringify({ storeId: sid, text }),
  });
  return mapInvoiceDraft(row);
}

/** A ready-made sample invoice, for demoing the review flow without a photo. */
export async function getSampleInvoice(storeId?: string): Promise<InvoiceDraft> {
  const q = storeId ? `?storeId=${encodeURIComponent(storeId)}` : '';
  const row = await request<InvoiceDraftRow>(`/api/invoices/sample${q}`);
  return mapInvoiceDraft(row);
}

/** Correct a draft invoice line's qty/cost before confirming it. */
export async function updateInvoiceLine(
  draftId: string,
  line: InvoiceLine,
): Promise<void> {
  await request(`/api/invoices/${encodeURIComponent(draftId)}/lines/${encodeURIComponent(line.id)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      qty: Math.max(1, Math.round(line.qty)),
      unitCostCents: Math.max(0, Math.round(line.cost * 100)),
    }),
  });
}

/** Post only the lines the user confirmed. Unconfirmed lines are dropped. */
export async function deleteInvoiceDraft(id: string): Promise<void> {
  await request(`/api/invoices/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function postInvoiceDraft(
  draftId: string,
  lines: InvoiceLine[],
): Promise<Movement[]> {
  const confirmed = lines.filter((l) => l.confirmed);
  if (confirmed.length === 0) throw new Error('Confirm at least one line before posting.');
  // Push any qty/cost edits the user made in the draft table first:
  // the backend posts the stored line values, so edits sent only with the
  // confirm call used to be silently ignored. Re-saving an unchanged
  // line is harmless.
  for (const line of confirmed) {
    await updateInvoiceLine(draftId, line);
  }
  const res = await request<{ movements: MovementRow[] }>(
    `/api/invoices/${encodeURIComponent(draftId)}/confirm`,
    {
      method: 'POST',
      body: JSON.stringify({ lineIds: confirmed.map((l) => l.id) }),
    },
  );
  const products = await getCatalog();
  const byId = new Map(
    products.map((p) => [
      p.id,
      { ...p, cost_cents: Math.round(p.cost * 100), price_cents: Math.round(p.price * 100) } as ProductRow,
    ]),
  );
  return res.movements.map((m) => mapMovement(m, byId));
}

/* ----------------------------------------------------------------- stores */

export async function getStores(): Promise<Store[]> {
  const rows = await request<StoreRow[]>('/api/stores');
  return rows.map(mapStore);
}

export async function updateStore(
  storeId: string,
  patch: Partial<Pick<Store, 'marginPct' | 'pricingMethod' | 'status' | 'commanderModel'>> & {
    name?: string;
    city?: string;
    address?: string;
  },
): Promise<Store> {
  // marginPct is per-product, not per-store: it is applied via rollout,
  // interpreted as markup % unless pricingMethod is gross_margin.
  if (patch.marginPct !== undefined) {
    await request(`/api/stores/${encodeURIComponent(storeId)}/rollout`, {
      method: 'POST',
      body: JSON.stringify({ defaultMarginPct: patch.marginPct, pricingMethod: patch.pricingMethod }),
    });
  }
  const namePatch: Record<string, string> = {};
  if (patch.name) namePatch.name = patch.name;
  if (patch.city) namePatch.city = patch.city;
  if (patch.address) namePatch.address = patch.address;
  if (Object.keys(namePatch).length > 0) {
    await request(`/api/stores/${encodeURIComponent(storeId)}`, {
      method: 'PATCH',
      body: JSON.stringify(namePatch),
    });
  }
  const stores = await getStores();
  const store = stores.find((s) => s.id === storeId);
  if (!store) throw new Error('Store not found after update.');
  return store;
}

/* ----------------------------------------------------------------- ledger */

export async function createStore(input: { name: string; code: string; city: string; pricingMethod: "markup" | "gross_margin"; pricingPct: number }): Promise<Store> { const row = await request<StoreRow>("/api/stores", { method: "POST", body: JSON.stringify(input) }); return mapStore(row); }

export async function getMovements(storeId?: string): Promise<Movement[]> {
  const q = storeId ? `?storeId=${encodeURIComponent(storeId)}` : '';
  const rows = await request<MovementRow[]>(`/api/movements${q}`);
  // Map against the full catalog, not one store's stocked list, or
  // movements for products not stocked at the default store would render
  // with a blank name/barcode.
  const products = await getCatalog();
  const byId = new Map(
    products.map((p) => [
      p.id,
      { ...p, cost_cents: Math.round(p.cost * 100), price_cents: Math.round(p.price * 100) } as ProductRow,
    ]),
  );
  return rows.map((r) => mapMovement(r, byId));
}

/* ------------------------------------------------------------ cycle count */

export async function postCycleCount(input: {
  barcode: string;
  countedQty: number;
  storeId?: string;
}): Promise<Movement> {
  const { product, storeId } = await resolveProduct(input.barcode, input.storeId);
  const res = await request<{
    cycleCount: { id: string };
    variance: number;
    movement: MovementRow | null;
    onHand: number;
  }>('/api/movements/cycle-counts', {
    method: 'POST',
    body: JSON.stringify({ storeId, productId: product.id, countedQty: input.countedQty }),
  });
  const byId = new Map([[product.id, { ...product, cost_cents: Math.round(product.cost * 100), price_cents: Math.round(product.price * 100) } as ProductRow]]);
  if (res.movement) return mapMovement(res.movement, byId);
  // No variance: no ledger movement was posted. Return a zero-qty count record.
  return {
    id: res.cycleCount.id,
    type: 'count',
    barcode: product.barcode,
    productName: product.name,
    qty: 0,
    delta: 0,
    cost: 0,
    price: product.price,
    reason: `Cycle count: counted ${input.countedQty}, matches book stock`,
    storeId,
    createdAt: new Date().toISOString(),
  };
}

/* -------------------------------------------------------- v0.2.0: back office */

export interface Promotion {
  id: string;
  store_id: string;
  product_id: string;
  name: string;
  type: 'multibuy' | 'bogo' | 'percent_off';
  buy_qty: number;
  free_qty: number;
  pay_cents: number | null;
  pct_off: number | null;
  starts_at: string | null;
  ends_at: string | null;
  active: boolean;
}

export interface PricedLine {
  product_id: string;
  qty: number;
  unitPriceCents: number;
  totalCents: number;
  discountCents: number;
  promotionId: string | null;
  promotionName: string | null;
}

export async function getPromotions(storeId?: string): Promise<Promotion[]> {
  const sid = await defaultStoreId(storeId);
  return request<Promotion[]>(`/api/promotions?storeId=${encodeURIComponent(sid)}`);
}

export async function createPromotion(input: {
  storeId?: string;
  productId: string;
  name: string;
  type: Promotion['type'];
  buyQty?: number;
  freeQty?: number;
  payCents?: number;
  pctOff?: number;
}): Promise<Promotion> {
  const sid = await defaultStoreId(input.storeId);
  return request<Promotion>('/api/promotions', {
    method: 'POST',
    body: JSON.stringify({
      storeId: sid,
      productId: input.productId,
      name: input.name,
      type: input.type,
      buyQty: input.buyQty ?? 1,
      freeQty: input.freeQty ?? 0,
      payCents: input.payCents,
      pctOff: input.pctOff,
    }),
  });
}

export async function togglePromotion(id: string, active: boolean): Promise<Promotion> {
  return request<Promotion>(`/api/promotions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ active }),
  });
}

export async function quotePrices(
  lines: { productId: string; qty: number; unitPriceCents: number }[],
  storeId?: string,
): Promise<{ lines: PricedLine[]; totalCents: number; discountCents: number }> {
  const sid = await defaultStoreId(storeId);
  return request('/api/promotions/quote', {
    method: 'POST',
    body: JSON.stringify({ storeId: sid, lines }),
  });
}

/* ------------------------------------------------------------ price book */

export async function pushPriceBook(
  items: { productId: string; priceCents: number }[],
  storeId?: string,
): Promise<{ pushedCount: number; items: { productId: string; name: string; barcode: string; priceCents: number }[] }> {
  const sid = await defaultStoreId(storeId);
  return request('/api/commander/price-book/push', {
    method: 'POST',
    body: JSON.stringify({ storeId: sid, items }),
  });
}

/* ------------------------------------------------------------------- fuel */

export interface FuelTank {
  id: string;
  store_id: string;
  grade: string;
  capacity_gallons: string | number;
  current_gallons: string | number;
  last_reading_gallons?: string | number | null;
  last_reading_at?: string | null;
}

export async function getFuelTanks(storeId?: string): Promise<FuelTank[]> {
  const sid = await defaultStoreId(storeId);
  return request<FuelTank[]>(`/api/fuel/tanks?storeId=${encodeURIComponent(sid)}`);
}

export async function createFuelTank(input: {
  grade: string;
  capacityGallons: number;
  currentGallons?: number;
  storeId?: string;
}): Promise<FuelTank> {
  const sid = await defaultStoreId(input.storeId);
  return request<FuelTank>('/api/fuel/tanks', {
    method: 'POST',
    body: JSON.stringify({
      storeId: sid,
      grade: input.grade,
      capacityGallons: input.capacityGallons,
      currentGallons: input.currentGallons ?? 0,
    }),
  });
}

export async function recordFuelDelivery(input: {
  tankId: string;
  gallons: number;
  costCents: number;
  bolNumber?: string;
  supplier?: string;
  storeId?: string;
}): Promise<{ delivery: unknown; newLevel: number }> {
  const sid = await defaultStoreId(input.storeId);
  return request('/api/fuel/deliveries', {
    method: 'POST',
    body: JSON.stringify({
      storeId: sid,
      tankId: input.tankId,
      gallons: input.gallons,
      costCents: input.costCents,
      bolNumber: input.bolNumber,
      supplier: input.supplier,
    }),
  });
}

export async function recordFuelReading(input: {
  tankId: string;
  gallons: number;
}): Promise<{ reading: unknown; bookLevelGallons: number; varianceGallons: number }> {
  return request('/api/fuel/readings', {
    method: 'POST',
    body: JSON.stringify({ tankId: input.tankId, gallons: input.gallons, source: 'gauge' }),
  });
}

/* ---------------------------------------------------------------- lottery */

export interface LotteryGame {
  id: string;
  game_number: string;
  name: string;
  ticket_price_cents: number;
  tickets_per_pack: number;
}

export interface LotteryPack {
  id: string;
  store_id: string;
  game_id: string;
  pack_number: string;
  status: 'active' | 'settled' | 'returned';
  tickets_sold: number;
  game_number: string;
  game_name: string;
  ticket_price_cents: number;
  tickets_per_pack: number;
  tickets_remaining: number;
  remaining_value_cents: number;
  sold_value_cents: number;
}

export async function getLotteryGames(): Promise<LotteryGame[]> {
  return request<LotteryGame[]>('/api/lottery/games');
}

export async function createLotteryGame(input: {
  gameNumber: string;
  name: string;
  ticketPriceCents: number;
  ticketsPerPack: number;
}): Promise<LotteryGame> {
  return request<LotteryGame>('/api/lottery/games', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function getLotteryPacks(storeId?: string): Promise<LotteryPack[]> {
  const sid = await defaultStoreId(storeId);
  return request<LotteryPack[]>(`/api/lottery/packs?storeId=${encodeURIComponent(sid)}`);
}

export async function activateLotteryPack(input: {
  gameId: string;
  packNumber: string;
  storeId?: string;
}): Promise<LotteryPack> {
  const sid = await defaultStoreId(input.storeId);
  return request<LotteryPack>('/api/lottery/packs', {
    method: 'POST',
    body: JSON.stringify({ storeId: sid, gameId: input.gameId, packNumber: input.packNumber }),
  });
}

export async function sellLotteryTickets(
  packId: string,
  tickets: number,
): Promise<{ pack: LotteryPack; ticketsSold: number; soldValueCents: number }> {
  return request(`/api/lottery/packs/${encodeURIComponent(packId)}/sell`, {
    method: 'POST',
    body: JSON.stringify({ tickets }),
  });
}

export async function settleLotteryPack(
  packId: string,
): Promise<{ pack: LotteryPack; soldValueCents: number }> {
  return request(`/api/lottery/packs/${encodeURIComponent(packId)}/settle`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

/* --------------------------------------------------------------- ordering */

export interface Supplier {
  id: string;
  name: string;
  contact?: string | null;
  phone?: string | null;
  email?: string | null;
}

export interface PurchaseOrder {
  id: string;
  store_id: string;
  supplier_id: string;
  supplier_name: string;
  status: 'draft' | 'sent' | 'received' | 'cancelled';
  total_cost_cents: number;
  line_count: number;
  created_at: string;
  lines?: { product_id: string; product_name: string; barcode: string; qty: number; unit_cost_cents: number }[];
}

export async function getSuppliers(): Promise<Supplier[]> {
  return request<Supplier[]>('/api/ordering/suppliers');
}

export async function createSupplier(input: {
  name: string;
  contact?: string;
  phone?: string;
  email?: string;
}): Promise<Supplier> {
  return request<Supplier>('/api/ordering/suppliers', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function getPurchaseOrders(storeId?: string): Promise<PurchaseOrder[]> {
  const sid = await defaultStoreId(storeId);
  return request<PurchaseOrder[]>(`/api/ordering/purchase-orders?storeId=${encodeURIComponent(sid)}`);
}

export async function createPurchaseOrder(input: {
  supplierId: string;
  lines: { productId: string; qty: number; unitCostCents: number }[];
  storeId?: string;
}): Promise<PurchaseOrder> {
  const sid = await defaultStoreId(input.storeId);
  return request<PurchaseOrder>('/api/ordering/purchase-orders', {
    method: 'POST',
    body: JSON.stringify({ storeId: sid, supplierId: input.supplierId, lines: input.lines }),
  });
}

export async function sendPurchaseOrder(id: string): Promise<PurchaseOrder> {
  return request<PurchaseOrder>(`/api/ordering/purchase-orders/${encodeURIComponent(id)}/send`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function receivePurchaseOrder(id: string): Promise<{ receivedLines: number }> {
  return request(`/api/ordering/purchase-orders/${encodeURIComponent(id)}/receive`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function getOrderSuggestions(storeId?: string): Promise<{
  product_id: string;
  barcode: string;
  name: string;
  cost_cents: number;
  par_qty: number;
  reorder_point: number;
  on_hand: number;
  suggested_qty: number;
}[]> {
  const sid = await defaultStoreId(storeId);
  return request(`/api/ordering/suggest?storeId=${encodeURIComponent(sid)}`);
}

/* ------------------------------------------------------------ daily close */

export interface DailyClose {
  id: string;
  store_id: string;
  close_date: string;
  expected_sales_cents: number;
  counted_cash_cents: number;
  card_cents: number;
  lottery_cents: number;
  over_short_cents: number;
  notes?: string | null;
}

export async function getDailyCloses(storeId?: string): Promise<DailyClose[]> {
  const sid = await defaultStoreId(storeId);
  return request<DailyClose[]>(`/api/daily-closes?storeId=${encodeURIComponent(sid)}`);
}

export async function createDailyClose(input: {
  closeDate: string;
  countedCashCents: number;
  cardCents?: number;
  lotteryCents?: number;
  notes?: string;
  storeId?: string;
}): Promise<DailyClose> {
  const sid = await defaultStoreId(input.storeId);
  return request<DailyClose>('/api/daily-closes', {
    method: 'POST',
    body: JSON.stringify({
      storeId: sid,
      closeDate: input.closeDate,
      countedCashCents: input.countedCashCents,
      cardCents: input.cardCents ?? 0,
      lotteryCents: input.lotteryCents ?? 0,
      notes: input.notes,
    }),
  });
}

/* ---------------------------------------------------------------- billing */

export interface BillingPlan {
  plan: 'core' | 'pro';
  name: string;
  priceRangeCents: [number, number];
  priceRange: string;
  features: string[];
}

export interface Subscription {
  id: string;
  store_id: string;
  plan: 'core' | 'pro';
  price_cents: number;
  status: string;
  started_at: string;
}

export async function getBillingPlans(): Promise<BillingPlan[]> {
  return request<BillingPlan[]>('/api/billing/plans');
}

export async function getSubscription(storeId?: string): Promise<Subscription | null> {
  const sid = await defaultStoreId(storeId);
  return request<Subscription | null>(`/api/billing/${encodeURIComponent(sid)}`);
}

export async function subscribe(input: {
  plan: 'core' | 'pro';
  priceCents: number;
  storeId?: string;
}): Promise<Subscription & { payment: string; paymentNote: string }> {
  const sid = await defaultStoreId(input.storeId);
  return request('/api/billing/subscribe', {
    method: 'POST',
    body: JSON.stringify({ storeId: sid, plan: input.plan, priceCents: input.priceCents }),
  });
}

/* ------------------------------------------------- login + roles (v0.3.0) */

export type Role = 'owner' | 'manager' | 'employee';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  /** Employee's store; null for an owner (every store in the company). */
  storeId: string | null;
  companyId?: string | null;
  isPlatformAdmin?: boolean;
  active?: boolean;
}

export interface ManagedUser extends AuthUser {
  storeName: string | null;
  createdAt: string;
  lastLoginAt: string | null;
  /** Invited but has not set a password yet. */
  pendingInvite?: boolean;
}

/** True when no account exists yet and the owner setup screen should show. */
export async function getAuthStatus(signal?: AbortSignal): Promise<{ needsSetup: boolean }> {
  return request('/api/auth/status', { signal });
}

/** One-time first-run owner creation. Stores the session token. */
export async function setupOwner(input: {
  name: string;
  email: string;
  password: string;
}): Promise<AuthUser> {
  const res = await request<{ token: string; user: AuthUser }>('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  setToken(res.token);
  return res.user;
}

export async function login(email: string, password: string): Promise<AuthUser> {
  const res = await request<{ token: string; user: AuthUser }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  setToken(res.token);
  return res.user;
}

export async function logout(): Promise<void> {
  try {
    await request('/api/auth/logout', { method: 'POST', body: JSON.stringify({}) });
  } finally {
    setToken(null);
  }
}

/** The signed-in user, or null when the stored token is missing/dead. */
export async function getMe(): Promise<AuthUser | null> {
  if (!getToken()) return null;
  try {
    const res = await request<{ user: AuthUser }>('/api/auth/me');
    return res.user;
  } catch {
    return null;
  }
}

/* Owner-only user admin. */

export async function listUsers(): Promise<ManagedUser[]> {
  return request<ManagedUser[]>('/api/auth/users');
}

export async function createUser(input: {
  name: string;
  email: string;
  password: string;
  role: Role;
  storeId?: string;
}): Promise<AuthUser> {
  return request<AuthUser>('/api/auth/users', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateUser(
  id: string,
  patch: {
    name?: string;
    role?: Role;
    storeId?: string | null;
    active?: boolean;
    /** Owner password reset: new password, signs the person out. */
    password?: string;
  },
): Promise<AuthUser> {
  return request<AuthUser>(`/api/auth/users/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}


export interface AuditEntry {
  id: string;
  email: string | null;
  action: string;
  detail: string | null;
  storeName: string | null;
  createdAt: string;
}

/* Password recovery + invites (v0.6.0). */

export async function forgotPassword(
  email: string,
): Promise<{ message: string; mailConfigured: boolean }> {
  return request('/api/auth/forgot', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
}

export async function tokenInfo(token: string): Promise<{
  valid: boolean;
  purpose?: 'reset' | 'invite';
  email?: string;
  name?: string;
}> {
  return request('/api/auth/token-info', {
    method: 'POST',
    body: JSON.stringify({ token }),
  });
}

export async function resetPassword(token: string, password: string): Promise<void> {
  await request('/api/auth/reset', {
    method: 'POST',
    body: JSON.stringify({ token, password }),
  });
}

/** Accept an invite: sets the password, activates, stores the session. */
export async function acceptInvite(
  token: string,
  password: string,
): Promise<AuthUser> {
  const res = await request<{ token: string; user: AuthUser }>(
    '/api/auth/accept-invite',
    { method: 'POST', body: JSON.stringify({ token, password }) },
  );
  setToken(res.token);
  return res.user;
}

export interface InviteResult {
  inviteLink: string;
  emailSent: boolean;
 emailError?: { reason: 'not_configured' | 'refused' | 'unreachable'; detail?: string };
}

export async function inviteUser(input: {
  name: string;
  email: string;
  role: Role;
  storeId?: string;
}): Promise<AuthUser & InviteResult> {
  return request('/api/auth/users/invite', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function resendInvite(id: string): Promise<InviteResult> {
  return request(`/api/auth/users/${encodeURIComponent(id)}/resend-invite`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

/* Companies (platform admin only, v0.8.0). */

export interface Company {
  id: string;
  name: string;
  createdAt: string;
  stores: number;
  users: number;
}

export async function listCompanies(): Promise<Company[]> {
  return request<Company[]>('/api/auth/companies');
}

export async function createCompany(input: {
  companyName: string;
  ownerName: string;
  ownerEmail: string;
}): Promise<{ company: { id: string; name: string } } & InviteResult> {
  return request('/api/auth/companies', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Recent activity + security events (owner only). */
export async function getAudit(): Promise<AuditEntry[]> {
  return request<AuditEntry[]>('/api/auth/audit');
}

/* -------------------------------------- profit & shrinkage (v0.4.0) */

export interface ProfitReport {
  storeId: string | null;
  includeSimulated?: boolean;
  from: string;
  to: string;
  revenueCents: number;
  transactions: number;
  unitsSold: number;
  cogsCents: number;
  grossProfitCents: number;
  grossMarginPct: number | null;
  lossByType: { type: string; units: number; valueCents: number }[];
  lossUnits: number;
  lossValueCents: number;
  returnUnits: number;
  inventoryValueCents: number;
  inventoryUnits: number;
  turnover: number | null;
  byProduct: {
    productId: string;
    name: string;
    barcode: string;
    unitsSold: number;
    revenueEstCents: number;
    cogsCents: number;
    profitEstCents: number;
  }[];
}

/** Owner/manager only; a manager is pinned to their own store server-side. */
export async function getProfitReport(input: {
  storeId?: string;
  from: string;
  to: string;
  includeSimulated?: boolean;
}): Promise<ProfitReport> {
  const q = new URLSearchParams({ from: input.from, to: input.to });
  if (input.storeId) q.set('storeId', input.storeId);
  if (input.includeSimulated) q.set('includeSimulated', 'true');
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (tz) q.set('tz', tz);
  return request<ProfitReport>(`/api/reports/profit?${q.toString()}`);
}

/* --------------------------------------- CSV sales imports (v0.5.0) */

export interface ColumnMapping {
  barcode: string | null;
  qty: string | null;
  unitPrice: string | null;
  lineTotal: string | null;
  name: string | null;
}

export interface ImportLine {
  barcode: string;
  name: string;
  qty: number;
  unitPriceCents: number | null;
  lineTotalCents: number | null;
  productId: string | null;
  productName: string | null;
  onHand: number | null;
  status: 'posted' | 'unmatched' | 'insufficient_stock' | 'invalid';
  detail: string | null;
}

export interface ImportSummary {
  rowCount: number;
  postedCount: number;
  blockedCount: number;
  totalUnits: number;
  totalCents: number;
  revenueEstimated: boolean;
}

export interface ImportPreview {
  fatal: string | null;
  headers: string[];
  mapping: ColumnMapping;
  lines: ImportLine[];
  summary?: ImportSummary;
  duplicateFile: { filename: string; createdAt: string } | null; overlap: { reason: string; overlappingRows: number; previousFileName: string | null; message: string } | null;
}

export interface SalesImport {
  id: string;
  storeId: string;
  storeName: string;
  filename: string;
  status: string;
  rowCount: number;
  postedCount: number;
  blockedCount: number;
  totalUnits: number;
  totalCents: number;
  revenueEstimated: boolean;
  createdAt: string;
}

/** Preview a sales CSV. Posts nothing. Owner/manager only. */
export async function previewSalesImport(input: {
  storeId: string;
  csvText: string;
  mapping?: Partial<ColumnMapping>;
}): Promise<ImportPreview> {
  return request<ImportPreview>('/api/imports/sales/preview', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Confirm and post a sales CSV import. */
export async function confirmSalesImport(input: {
  storeId: string;
  filename: string;
  csvText: string;
  mapping?: Partial<ColumnMapping>;
}): Promise<{ id: string; lines: ImportLine[]; summary: ImportSummary }> {
  return request('/api/imports/sales', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function listSalesImports(storeId?: string): Promise<SalesImport[]> {
  const q = storeId ? `?storeId=${encodeURIComponent(storeId)}` : '';
  return request<SalesImport[]>(`/api/imports/sales${q}`);
}


/* Website leads (platform admin, v0.8.1). */

export interface Lead {
  id: string;
  name: string;
  store: string | null;
  email: string | null;
  phone: string | null;
  message: string;
  created_at: string;
}

export async function listLeads(): Promise<Lead[]> {
  return request<Lead[]>('/api/leads');
}

export interface Hosted {
  mode: 'test' | 'live' | null;
  email: boolean;
  cloudReader: boolean;
  plan?: 'core' | 'pro';
  pending?: boolean;
  manage?: boolean;
  status?: string;
  url?: string;
}
export async function hosted(action: 'status'|'checkout'|'portal', plan?: 'core'|'pro'): Promise<Hosted> {
  return request('/api/billing/hosted', {method:'POST', body:JSON.stringify({storeId:await defaultStoreId(),action,plan})});
}
function resolveDisplayTotal(row:any,reconciliation:any):number|undefined{const raw=row?.debug?.rawHeader??{};const total=Number(row?.totalCents??raw.totalCents??0)||undefined;const sub=Number(row?.subtotalCents??raw.subtotalCents??0)||0;const sav=Number(row?.savingsCents??raw.savingsCents??0)||0;const tax=Number(row?.taxCents??raw.taxCents??0)||0;const sur=Number(row?.surchargeCents??raw.surchargeCents??0)||Number((((row?.candidateTotals??raw.candidateTotals)??[]).find((c:any)=>/surcharge|fuel/i.test(String(c?.kind??"")+" "+String(c?.label??"")))?.amountCents)??0)||0;const lineNet=(Array.isArray(row?.lines)?row.lines:[]).reduce((a:number,l:any)=>a+Math.max(0,Math.round(Number(l?.qty??l?.quantity??1)*Number(l?.unitCostCents??l?.unit_cost_cents??l?.costCents??0))-Number(l?.discountCents??0)),0);const post=sav>0&&lineNet>0&&(Math.abs(lineNet-(sub+sav))<=Math.max(100,sub*0.02)||Math.abs(lineNet-sub)<=Math.max(100,sub*0.02));let derived=sub>0?(post?sub+tax+sur:sub-sav+tax+sur):0; while(derived>0&&lineNet>derived*1.6&&Math.abs(derived+100000-lineNet)<Math.abs(derived-lineNet))derived+=100000;const cand=[row?.expectedTotalCents,raw.expectedTotalCents,raw.grandTotalCents,reconciliation?.expectedTotalCents,...(((row?.candidateTotals??raw.candidateTotals)??[]).filter((c:any)=>/grand|total/i.test(String(c?.kind??"")+" "+String(c?.label??""))).map((c:any)=>c?.amountCents))].map((v:any)=>Number(v??0)).filter((v:number)=>v>0);if(total){const suf=[...cand,derived].filter(v=>v>total&&String(v).endsWith(String(total)));if(suf.length)return suf[0];if(sur>0&&derived===total+sur)return derived;if(cand[0]&&total<cand[0]*0.5)return cand[0];if(derived>0&&total<derived*0.5)return derived;return total;}return cand[0]??(derived>0?derived:undefined);}

/** Tiled OCR: slice the photo into 6 overlapping horizontal strips (30% of
 * height each, stepping 14%, so >half of each strip overlaps the next)
 * so Vision reads each band with text ~2.5x. The 4a8c30b low-overlap
 * 20% strips regressed live (United 3 garbage, Sam 14, 7-Eleven 2);
 * fuzzy strip alignment + dedupe handle the overlap duplicates.
 * taller in frame. Full photo still sent for header/total. Best-effort:
 * any failure returns undefined and the scan falls back to full-only. */
/** Exactly six overlapping 30%-tall strips, last anchored to bottom. The old floor-step loop emitted a 7th tail strip for most pixel heights, which the API rejected depending only on photo dimensions. */
export function visionStripRects(height: number): { y: number; h: number }[] {
  if (height < 600) return [];
  const stripH = Math.ceil(height * 0.3);
  return Array.from({ length: 6 }, (_, i) => ({ y: Math.round((i * (height - stripH)) / 5), h: stripH }));
}

async function imageStripsForVision(image: Blob): Promise<string[] | undefined> {
  try {
    const bmp = await createImageBitmap(image);
    const { width, height } = bmp;
    if (height < 600 || width < 200) return undefined;
    const strips: string[] = [];
    for (const { y, h } of visionStripRects(height)) {
      const canvas = document.createElement('canvas');
      const scale = Math.min(2, Math.max(1, 2400 / width)); canvas.width = Math.round(width * scale); canvas.height = Math.round(h * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.drawImage(bmp, 0, y, width, h, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', 0.922));
      if (!blob) return undefined;
      strips.push(await fileToBase64(blob));
    }
    return strips.length > 1 ? strips : undefined;
  } catch { return undefined; }
}
