/**
 * Google Cloud Vision OCR — the exact-details reader for invoice photos.
 *
 * Why this exists: the built-in reader (Tesseract.js, running on the
 * phone) cannot read the user's Red Bull invoice exactly, no matter how
 * the photo is cleaned or which settings are used — it was tested 8 ways
 * on that photo and never once got all 6 lines right (48→4, $53.11→
 * $63.11, whole rows lost). Tesseract is a free offline reader; Vision
 * is Google's document reader and reads this kind of invoice near
 * perfectly. The app keeps Tesseract as the fallback when no Vision key
 * is configured.
 *
 * Setup (owner): Google Cloud project → enable Cloud Vision API → create
 * an API key → set GOOGLE_VISION_API_KEY on the Render Web Service.
 * First 1,000 pages/month are free; after that ~$1.50 per 1,000 pages.
 * At one store's invoice volume that is effectively free.
 *
 * The response gives every word with its bounding box, so rows are
 * rebuilt from word positions (same idea as the Tesseract TSV path) and
 * then parsed by parseOcrRows in invoice.ts.
 */

export interface VisionWord {
  text: string;
  /** Left edge in pixels (image coordinates). */
  left: number;
  /** Vertical centre in pixels. */
  yc: number;
  height?: number;
  confidence?: number;  xc?: number;  width?: number;  dx?: number;  dy?: number;
}

export interface VisionRead {
  /** Full document text, as Vision read it. */
  text: string;
  /** Table rows rebuilt from word positions, top to bottom. */
  rows: string[];
  /** Image height in pixels, from the Vision page metadata. */
  imageHeight: number;
}

interface VisionApiResponse {
  responses?: {
    fullTextAnnotation?: {
      text?: string;
      pages?: {
        width?: number;
        height?: number;
        blocks?: {
          paragraphs?: {
            words?: {
              boundingBox?: {
                vertices?: { x?: number; y?: number }[];
              };
              symbols?: { text?: string; confidence?: number }[];
  confidence?: number;  xc?: number;  width?: number;  dx?: number;  dy?: number;
            }[];
          }[];
        }[];
      }[];
    };
    error?: { message?: string };
  }[];
}

/**
 * Group words into rows by vertical band, left to right within a row.
 *
 * Barcode rule (v0.1.11): a bare 12-digit barcode is printed on its own
 * line under an item's description, but on the real invoice it sits
 * closer to the NEXT item than to its own — close enough to fall inside
 * the row tolerance and get glued to the next item's row. That shifted
 * every barcode down one line on the live Red Bull scan (W PEACH showed
 * the 8.4oz barcode, ICED showed PEACH's). So a barcode word always
 * starts its own row, and ordinary words never join a barcode-only row;
 * parseOcrRows then attaches each bare barcode line to the item above
 * it, as the invoice prints it.
 */
export function groupVisionWords(words: VisionWord[], imageHeight: number): string[] {
  const vert = words.filter((w) => Math.abs(w.dy ?? 0) > Math.abs(w.dx ?? 0) && w.xc != null);
  if (words.length && vert.length > words.length / 2) { const dir = vert.reduce((s, w) => s + Math.sign(w.dy ?? 0), 0) >= 0 ? 1 : -1; return groupVisionWords(words.map((w) => ({ text: w.text, yc: dir > 0 ? -(w.xc ?? 0) : (w.xc ?? 0), left: dir > 0 ? w.yc : -w.yc, height: w.width ?? w.height, width: w.height, xc: w.yc, dx: 1, dy: 0, confidence: w.confidence })), imageHeight); }
  words = words.filter((w, i) => !words.some((o, j) => j !== i && Math.abs(o.yc - w.yc) <= Math.max(o.height??0, w.height??0) * 0.6 && Math.abs(o.left - w.left) <= Math.max(o.height??0, w.height??0) && o.text.toLowerCase().replace(/[^a-z0-9]/g, "") === w.text.toLowerCase().replace(/[^a-z0-9]/g, "") && ((o.confidence ?? 0) > (w.confidence ?? 0) || ((o.confidence ?? 0) === (w.confidence ?? 0) && j < i))));
  // Vision returns words in block/column order (every description, then
  // every price), not row order. Old grouping took the FIRST row within
  // tolerance and set its centre to the latest word (reduce ignored its
  // elements), so the anchor walked down a dense column chaining lines
  // into one mega-row: Sam 18 items collapsed to 3 junk lines, United
  // merged into garbled duplicates. Sort by y, keep true mean centre,
  // join NEAREST row, size tolerance from word height for dense receipts.
  const heights = words.map((w) => w.height ?? 0).filter((h) => h > 0).sort((a, b) => a - b);
  const med = heights.length ? heights[Math.floor(heights.length / 2)] : 0;
  const tol = med > 0 ? Math.max(5, Math.min(Math.max(14, imageHeight * 0.0065), med * 0.62)) : Math.max(8, Math.round(imageHeight * 0.0045));
  const isBarcode = (t: string) => /^\d{12}$/.test(t);
  const rows: { yc: number; sumY: number; words: { left: number; text: string }[] }[] = [];
  for (const w of [...words].sort((a, b) => a.yc - b.yc || a.left - b.left)) {
    if (isBarcode(w.text)) { rows.push({ yc: w.yc, sumY: w.yc, words: [{ left: w.left, text: w.text }] }); continue; }
    let best: (typeof rows)[number] | undefined; let bestDist = Infinity;
    for (const r of rows) { if (r.words.every((x) => isBarcode(x.text))) continue; const d = Math.abs(r.yc - w.yc); if (d <= tol && d < bestDist) { best = r; bestDist = d; } }
    if (best === undefined) { best = { yc: w.yc, sumY: 0, words: [] }; rows.push(best); }
    best.words.push({ left: w.left, text: w.text }); best.sumY += w.yc; best.yc = best.sumY / best.words.length;
  }
  rows.sort((a, b) => a.yc - b.yc);
  return rows.map((r) => r.words.sort((a, b) => a.left - b.left).map((w) => w.text).join(' ')).filter(Boolean);
}

/**
 * Read an invoice photo with Google Cloud Vision DOCUMENT_TEXT_DETECTION.
 * `fetchFn` is injectable so tests can run without a key or network.
 */
export async function readInvoiceWithVision(
  imageBase64: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<VisionRead> {
  const clean = imageBase64.replace(/^data:image\/\w+;base64,/, '');
  const res = await fetchFn(
    `https://vision.googleapis.com/v1/images:annotate?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [
          {
            image: { content: clean },
            features: [{ type: 'DOCUMENT_TEXT_DETECTION' }], imageContext: { languageHints: ['en'] },
          },
        ],
      }),
    },
  );
  if (!res.ok) {
    throw new Error(`Google Vision request failed (${res.status}).`);
  }
  const data = (await res.json()) as VisionApiResponse;
  const first = data.responses?.[0];
  if (first?.error) {
    throw new Error(`Google Vision error: ${first.error.message ?? 'unknown'}.`);
  }
  const annotation = first?.fullTextAnnotation;
  let text = annotation?.text ?? '';
  if (text.trim().length < 20) {
    throw new Error('Google Vision could not read any text from this photo.');
  }
  const page = annotation?.pages?.[0];
  const imageHeight = page?.height ?? 0;
  const words: VisionWord[] = [];
  for (const block of page?.blocks ?? []) {
    for (const para of block.paragraphs ?? []) {
      for (const word of para.words ?? []) {
        const vertices = word.boundingBox?.vertices ?? [];
        if (vertices.length === 0) continue;
        const xs = vertices.map((v) => v.x ?? 0);
        const ys = vertices.map((v) => v.y ?? 0);
        const textOut = (word.symbols ?? []).map((s) => s.text ?? '').join('');
        if (!textOut.trim()) continue;
        words.push({
          text: textOut,
          left: Math.min(...xs),
          yc: (Math.min(...ys) + Math.max(...ys)) / 2,
          height: Math.max(...ys) - Math.min(...ys),
            xc: (Math.min(...xs) + Math.max(...xs)) / 2,
            width: Math.max(...xs) - Math.min(...xs),
            dx: (vertices[1]?.x ?? 0) - (vertices[0]?.x ?? 0),
            dy: (vertices[1]?.y ?? 0) - (vertices[0]?.y ?? 0),
        });
      }
    }
  }
  return {
    text,
    rows: (() => { const rows = imageHeight > 0 ? groupVisionWords(words, imageHeight) : []; if (words.filter((w) => Math.abs(w.dy ?? 0) > Math.abs(w.dx ?? 0)).length > words.length / 2) text = rows.join('\n'); return rows; })(),
    imageHeight,
  };
}

/** Tiled OCR: browser sends overlapping horizontal strips; each strip is
 * read alone (text ~2.5x taller in frame), strip rows merge in order with
 * overlap de-duplicated, header/total text comes from the full read. */
function normRow(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function rowsSimilar(a: string, b: string): boolean {
  const na = normRow(a); const nb = normRow(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ta = na.split(' '); const tb = new Set(nb.split(' '));
  const nums = (t: string[]) => t.filter((x) => /\d/.test(x)).sort().join(',');
  const nna=nums(ta).split(',').filter(Boolean), nnb=nums([...tb]).split(',').filter(Boolean); const shared=nna.filter((x)=>nnb.includes(x)); const strong=shared.some((x)=>x.replace(/[^0-9]/g,'').length>=6||/\d+\.\d{2}/.test(x)); if (nums(ta)!==nums([...tb]) && !strong) return false;
  return ta.filter((x) => tb.has(x)).length / Math.max(ta.length, tb.size) >= 0.75;
}
export function mergeStripRows(strips: string[][]): string[] {
  let merged: string[] = [];
  for (const rows of strips) {
    const clean = rows.map((r) => r.trim()).filter(Boolean);
    if (!clean.length) continue;
    if (!merged.length) { merged = [...clean]; continue; }
    // Fuzzy suffix/prefix alignment: overlap rows are re-OCR'd, so prices/names
    // vary between strips. Pick the largest overlap whose rows mostly match,
    // instead of requiring near-exact matches (which failed live and duplicated
    // half of every strip, ballooning the merged set until it was discarded).
    const maxK = Math.min(merged.length, clean.length, 80);
    let overlap = 0;
    for (let k = maxK; k >= 1; k--) {
      let matches = 0;
      for (let i = 0; i < k; i++) if (rowsSimilar(merged[merged.length - k + i], clean[i])) matches++;
      if (k === 1 ? matches === 1 : matches >= Math.max(2, Math.ceil(k * 0.6))) { overlap = k; break; }
    }
    for(let i=0;i<overlap;i++){const prev=merged[merged.length-overlap+i],next=clean[i];const score=(r:string)=>(/\d+\.\d{2}/.test(r)?2:0)+(/\d{8,}/.test(r)?2:0)+Math.min(2,r.length/40);if(score(next)>score(prev))merged[merged.length-overlap+i]=next;}
    merged.push(...clean.slice(overlap));
  }
  // Drop near-duplicate rows left by imperfect overlap alignment (same row
  // re-read in the next strip), keeping the first occurrence. Window-limited
  // so legitimately repeated rows far apart on the invoice survive.
  const out: string[] = [];
  for (const row of merged) {
    const dup = out.slice(-50).some((prev) => rowsSimilar(prev, row) && /\d/.test(row));
    if (!dup) out.push(row);
  }
  return out;
}
export async function readInvoiceWithVisionTiled(imageBase64: string, stripBase64: string[] | undefined, apiKey: string, fetchFn: typeof fetch = fetch): Promise<{ text: string; rows: string[]; imageHeight: number; stripText?: string; debug?: any }> {
  const strips = (stripBase64 ?? []).filter((s) => s && s.trim()).slice(0, 8);
  if (!strips.length) return readInvoiceWithVision(imageBase64, apiKey, fetchFn);
  const reads = await Promise.allSettled([imageBase64, ...strips].map((img) => readInvoiceWithVision(img, apiKey, fetchFn)));
  const full = reads[0].status === 'fulfilled' ? reads[0].value : null;
  const stripReads = reads.slice(1).flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  if (!full && !stripReads.length) throw reads[0].status === 'rejected' ? reads[0].reason : new Error('Google Vision could not read any text from this photo.');
  const stripRows = mergeStripRows(stripReads.map((r) => (r.rows.length ? r.rows : r.text.split(String.fromCharCode(10)))));
  const rows = stripRows.length >= (full?.rows.length ?? 0) ? stripRows : full!.rows;
  return { text: full?.text ?? stripReads.map((r) => r.text).join('\n'), stripText: stripRows.join('\n'), rows, imageHeight: full?.imageHeight ?? 0, debug: { stripCounts: stripReads.map((r) => r.rows.length), mergedRows: stripRows.length, fullRows: full?.rows.length ?? 0, usedRows: rows.length } };
}
