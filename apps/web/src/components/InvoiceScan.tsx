import { useState } from 'react';
import { tableReview, validCode, restoreNames, readCloseup, type Review, type ReviewItem } from './tableReview';
import { createWorker, PSM } from 'tesseract.js';
import {
  createManualInvoice, savedDrafts, reopenDraft,
  getSampleInvoice,
  postInvoiceDraft, deleteInvoiceDraft,
  scanInvoice,
  scanInvoiceText,
  type InvoiceDraft,
  type InvoiceLine,
} from '../api';

/**
 * Clean the photo before OCR: upscale 2x, grayscale, stretch the contrast
 * so faint dot-matrix print turns dark on white. On the user's Red Bull
 * photo this lifted the reader's hit rate on codes and totals from ~40%
 * to ~60% — still not perfect, which is why the paste-text path exists.
 *
 * Size cap (v0.1.13): the cleaned image is capped at 1600px wide. The
 * old 2400px cap produced a ~3MB PNG, and the browser's canvas encoder
 * makes it bigger still — the request crossed the API's 5MB body limit
 * and the server answered 500 "Internal server error" for every real
 * phone upload (proven live 2026-11-30). Vision reads this invoice
 * exactly at 1600px (proven by every direct probe), so the extra pixels
 * bought nothing.
 */
/**
 * Full-resolution image for the cloud (Google Vision) reader.
 *
 * preprocessImage() below caps width at 1600px, grayscales, contrast-
 * stretches and sharpens - fine for on-device Tesseract, but it destroys
 * small invoice text before Vision ever sees it (live reads came back
 * with most raw lines missing). Vision's DOCUMENT_TEXT_DETECTION wants
 * the original photo: native pixel dimensions, colour, no sharpening.
 * We only re-encode as high-quality JPEG to bake in EXIF orientation
 * (and to turn HEIC into something Vision accepts), stepping quality
 * down - and only as a last resort size - if the payload would exceed
 * the API/Vision request limits. ~6.5MB binary is ~8.7MB of base64.
 */
const CLOUD_IMAGE_MAX_BYTES = 6_500_000;
async function fullResImageForCloud(file: File): Promise<Blob> {
  // Lossless originals need no re-encode at all.
  if (file.type === 'image/png' && file.size <= CLOUD_IMAGE_MAX_BYTES) return file;
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('Could not read that image.'));
      i.src = url;
    });
    const encode = (scale: number, quality: number) =>
      new Promise<Blob | null>((resolve) => {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(null);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(resolve, 'image/jpeg', quality);
      });
    let best: Blob | null = null;
    for (const quality of [0.92, 0.88, 0.82, 0.76]) {
      const blob = await encode(1, quality);
      if (blob) { best = blob; if (blob.size <= CLOUD_IMAGE_MAX_BYTES) return blob; }
    }
    // Still too big at native size: shrink gently rather than fail.
    for (let scale = 0.85; scale >= 0.5; scale *= 0.85) {
      const blob = await encode(scale, 0.85);
      if (blob) { best = blob; if (blob.size <= CLOUD_IMAGE_MAX_BYTES) return blob; }
    }
    if (best) return best;
    throw new Error('Could not prepare that image.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function preprocessImage(file: File): Promise<{ blob: Blob; width: number; height: number }> {
  const url = URL.createObjectURL(file);
  try {
    // Respect EXIF orientation so portrait phone photos are upright.
    let bitmap: ImageBitmap | null = null;
    try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { bitmap = null; }
    const img = bitmap ?? await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not load the invoice photo.'));
      el.src = url;
    });
    let scale = Math.min(3, 1600 / img.width); if (img.height * scale > 3600) scale = 3600 / img.height;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return { blob: file, width: 0, height: 0 };
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const px = data.data;
    // Luminance histogram for contrast stretch (1st–99th percentile).
    const hist = new Array<number>(256).fill(0);
    for (let i = 0; i < px.length; i += 4) {
      const g = Math.round(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]);
      hist[g]++;
    }
    const total = px.length / 4;
    let lo = 0;
    let acc = 0;
    while (lo < 255 && acc < total * 0.01) acc += hist[lo++];
    let hi = 255;
    acc = 0;
    while (hi > 0 && acc < total * 0.01) acc += hist[hi--];
    if (hi <= lo) return { blob: file, width: canvas.width, height: canvas.height };
    const range = hi - lo;
    for (let i = 0; i < px.length; i += 4) {
      const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      const v = Math.max(0, Math.min(255, ((g - lo) / range) * 255));
      px[i] = v;
      px[i + 1] = v;
      px[i + 2] = v;
      px[i + 3] = 255;
    }
    const src=new Uint8ClampedArray(data.data); const W=canvas.width,H=canvas.height; for(let y=1;y<H-1;y++)for(let x=1;x<W-1;x++){const i=(y*W+x)*4; const v=src[i]*1.6-(src[i-4]+src[i+4]+src[i-W*4]+src[i+W*4])*0.15; data.data[i]=data.data[i+1]=data.data[i+2]=v;} ctx.putImageData(data, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/png'),
    );
    return { blob: blob ?? file, width: canvas.width, height: canvas.height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Rebuild invoice table rows from Tesseract's word positions (TSV level 5).
 * Plain OCR text scatters one row's fields across lines — the code on one
 * line, the money on another — which is why photo scans came back empty or
 * wrong. Words sharing a vertical band are one row, whatever order the
 * reader emitted them in.
 */
function groupWordsIntoRows(tsv: string, imageHeight: number): string[] {
  const tol = Math.max(14, Math.round(imageHeight * 0.0065));
  const rows: { yc: number; words: { left: number; text: string }[] }[] = [];
  for (const line of tsv.split('\n').slice(1)) {
    const c = line.split('\t');
    if (c[0] !== '5' || !c[11] || !c[11].trim()) continue;
    const left = Number(c[6]);
    const top = Number(c[7]);
    const h = Number(c[9]);
    if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(h)) continue;
    const yc = top + h / 2;
    let g = rows.find((r) => Math.abs(r.yc - yc) <= tol);
    if (!g) {
      g = { yc, words: [] };
      rows.push(g);
    }
    g.words.push({ left, text: c[11].trim() });
    g.yc = g.words.reduce((s) => s + yc, 0) / g.words.length;
  }
  rows.sort((a, b) => a.yc - b.yc);
  return rows
    .map((r) =>
      r.words
        .sort((a, b) => a.left - b.left)
        .map((w) => w.text)
        .join(' '),
    )
    .filter(Boolean);
}

function ocrQualityScore(text: string): number {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length < 5) return 0;
  let good = 0;
  for (const t of tokens) {
    if (/^\$?\d[\d,]*\.\d{2}$/.test(t) || /^\d{6,14}$/.test(t)) { good++; continue; }
    const letters = t.replace(/[^A-Za-z]/g, '');
    if (letters.length >= 3 && /[aeiouAEIOU]/.test(letters)) good++;
  }
  return good / tokens.length;
}
function scanScore(d: any): number {
  const lines = Array.isArray(d?.lines) ? d.lines : [];
  const priced = lines.filter((l: any) => Number(l?.unitCostCents || 0) > 0 || Number(l?.totalCents || 0) > 0).length;
  const zero = lines.length - priced;
  const raw = String(d?.rawText || '');
  const keywords = (raw.match(/\b(total|subtotal|invoice|tax|qty|amount|price|item|receipt)\b/gi) || []).length;
  return ocrQualityScore(raw) * 100 + priced * 8 + lines.length * 2 + keywords * 4 + (Number(d?.totalCents || 0) > 0 ? 15 : 0) + (d?.supplierName ? 10 : 0) - zero * 6;
}
function isGarbledScan(d: any): boolean {
  const lines = Array.isArray(d?.lines) ? d.lines : [];
  const priced = lines.filter((l: any) => Number(l?.unitCostCents || 0) > 0 || Number(l?.totalCents || 0) > 0).length;
  const raw = String(d?.rawText || '');
  if (priced === 0) return true;
  if (lines.length > 0 && (lines.length - priced) / lines.length > 0.6) return true;
  // Rotated photos OCR as garbled raw text even when the server returns a draft.
  if (raw && ocrQualityScore(raw) < 0.42 && priced < 3) return true;
  return false;
}
async function rotateBlob(blob: Blob, degrees: 90 | 180 | 270): Promise<Blob> {
  const bmp = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = degrees === 180 ? bmp.width : bmp.height; canvas.height = degrees === 180 ? bmp.height : bmp.width;
  const ctx = canvas.getContext('2d');
  if (!ctx) return blob;
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((degrees * Math.PI) / 180);
  ctx.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b ?? blob), 'image/jpeg', 0.92));
}
export default function InvoiceScan() {
  const [draft, setDraft] = useState<InvoiceDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [cloudRead, setCloudRead] = useState(() => { try { return localStorage.getItem('vsr-cloud-read') !== '0'; } catch { return true; } });
  const [layout,setLayout]=useState('auto');
  const [review,setReview]=useState<Review|null>(null);
  const [verified,setVerified]=useState(false);
  const [ocrStatus, setOcrStatus] = useState<string | null>(null);
  const [ocrText, setOcrText] = useState<string | null>(null);
  const [showManual, setShowManual] = useState(false);
  const [showPaste, setShowPaste] = useState(false);
  const [pasteText, setPasteText] = useState('');

  async function handlePaste() {
    if (pasteText.trim().length < 20) {
      setError('Paste the invoice text first — open the photo in Photos, select the text, copy it, and paste it here.');
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      setDraft(await scanInvoiceText(pasteText));
      setMessage('Draft created from the pasted text — review each line before posting.');
      setShowPaste(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not read any invoice lines from that text.');
    } finally {
      setBusy(false);
    }
  }
  const [manualSupplier, setManualSupplier] = useState('');
  const [manualInvoiceNo, setManualInvoiceNo] = useState('');
  const [manualLines, setManualLines] = useState<
    ReviewItem[]
  >([{ name: '', qty: '', cost: '' }]);
  const reviewCents = manualLines.reduce((sum, l) => sum + Number(l.qty) *
    (Math.round(Number(l.cost)*100) - Math.round(Number(l.discount || 0)*100)), 0);
  const incomplete = manualLines.some(l => !l.qty || (+l.qty > 0 && !l.cost));
  const receipt = review?.supplier==="Sam's Club";
  const documentTotal=review?.total || (receipt && !incomplete ? (reviewCents/100).toFixed(2) : '');

  const [history,setHistory]=useState<Awaited<ReturnType<typeof savedDrafts>>>([]);
  async function handleManual(saveOnly=false) {
    if(review && !saveOnly && (!verified || manualLines.some(l=>!l.name.trim() || !/^\d+$/.test(l.qty) ||
      (+l.qty>0 && (!/^\d+(\.\d{1,2})?$/.test(l.cost) || (l.discount && (!/^\d+(\.\d{1,2})?$/.test(l.discount)||+l.discount>+l.cost)) ||
      (l.barcode && !validCode(l.barcode))))))){
      setError('Verify all rows, quantities, UPCs and costs. Use zero quantity to skip a row.');return;
    }
    if(saveOnly && manualLines.some(l=>!l.name.trim() || !/^\d+$/.test(l.qty) || Number(l.cost)<Number(l.discount||0) || (!!l.barcode&&!validCode(l.barcode)))){setError('Check product names, UPCs, quantities and discounts.');return;}
    const lines = manualLines
      .filter((l) => l.name.trim() && (saveOnly || Number(l.qty) > 0))
      .map((l) => ({
        name: l.name.trim(), barcode: (review ? l.barcode?.trim().replace(/^0{1,2}(?=\d{12}$)/,'') : l.barcode?.trim()) || undefined,
        qty: Number(l.qty), missingPrice:!l.cost, printedCode:l.barcode||undefined, discountCents:Math.round(Number(l.discount||0)*100),
        unitCostCents: Math.round(Number(l.cost || 0) * 100)-Math.round(Number(l.discount||0)*100),
      }));
    if (lines.some(l => l.barcode && !/^\d{12}$/.test(l.barcode))) {
      setError('Enter a 12-digit UPC or leave it blank for exact name matching.');
      return;
    }
    if (!manualSupplier.trim()) {
      setError('Enter the supplier name for the manual invoice.');
      return;
    }
    if (lines.length === 0) {
      setError('Enter at least one line with a product name and a quantity.');
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      setDraft(await createManualInvoice(manualSupplier.trim(), manualInvoiceNo.trim(), lines,undefined,{
        invoiceDate:review?.date||undefined,totalCents:documentTotal?Math.round(+documentTotal*100):undefined,
        subtotalCents:receipt?reviewCents:undefined
      }));
      setMessage('Manual draft created — review each line before posting.');
      setHistory([]);setReview(null);
      setManualLines([{name:'',qty:'',cost:''}]);
      setShowManual(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not create the manual draft.');
    } finally {
      setBusy(false);
    }
  }

  /**
   * Read the photo with Tesseract.js ON THE PHONE for a fallback, then send
   * the CLEANED image (PNG) to the server, where Vision/OpenAI reads it.
   * The original file is never sent: an iPhone photo is HEIC, which Vision
   * cannot read, and sending it made every phone scan silently fall back
   * to the phone reader's garbled text (v0.1.12).
   */
  async function handleFile(file: File) {
    if (!file.type.startsWith('image/')) {
      setError('That file is not a photo. Take a photo or pick an image of the invoice.');
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    setOcrText(null);
    setVerified(false);
    setShowManual(false);
    setReview(null);
    setManualLines([{name:'',qty:'',cost:''}]);
    let worker: Awaited<ReturnType<typeof createWorker>> | null = null;
    try {
      setOcrStatus('Cleaning up the photo…');
      let clean = await preprocessImage(file);
      // Vision gets the full-resolution photo; only Tesseract gets the
      // downscaled/greyscaled `clean` image. Fall back to clean if the
      // browser cannot decode the original (e.g. HEIC off Safari).
      const cloudBlob = cloudRead ? await fullResImageForCloud(file).catch(() => clean.blob) : null;
      setOcrStatus('Reading the invoice photo…');
      let text = '';
      let rows: string[] = [];
      try {
      worker = await createWorker('eng', undefined, {
        logger: (m) => {
          if (m.status === 'recognizing text' && typeof m.progress === 'number') {
            setOcrStatus(`Reading the invoice photo… ${Math.round(m.progress * 100)}%`);
          }
        },
      });
      // PSM 6: one uniform block of text — reads dense invoice tables far
      // better than the default auto page segmentation (PSM 3), which
      // scrambles table rows and is why clean photos came back unreadable.
      await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
      // Ask for TSV too: word positions let the server rebuild each table
      // row from words sharing a vertical band, instead of trusting the
      // reader's line order (which splits one row across several lines).
      const { data } = await worker.recognize(clean.blob, {}, { text: true, tsv: true });
      text = data.text ?? '';
      if(!cloudRead){
        const result=await tableReview(file,worker,text,ocrQualityScore(text)<0.35,layout);
        if(!result && layout!=='auto')throw new Error('Could not locate this table. Take a closer photo or enter the lines manually.');
        if(result){
          setOcrStatus('Checking product names against saved drafts…');
          const refs=(await savedDrafts().catch(()=>[])).filter(d=>d.supplier===result.supplier).slice(0,4);
          const history=await Promise.allSettled(refs.map(d=>reopenDraft(d.id)));
          const reviewed=restoreNames(result,history.flatMap(d=>d.status==='fulfilled'?[d.value]:[]));
          setReview(reviewed);setManualSupplier(result.supplier);setManualInvoiceNo('');
          setManualLines(reviewed.items.length?reviewed.items:[{name:'',qty:'',cost:''}]);
          setOcrText(result.text);setShowManual(true);return;
        }
      }
      // On ruled case tables a single block can read grid lines as digits.
      // Retry locally with automatic segmentation, retaining the first pass
      // as positioned rows so the API can choose the stronger validated set.
      if (text.split('\n').filter(r => /\b\d{11,14}\b.*?\b[il]?cs\b/i.test(r)).length >= 2) {
        setOcrStatus('Checking case prices and barcodes…');
        await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
        const retry = await worker.recognize(clean.blob);
        if (retry.data.text.split('\n').filter(r => /\b\d{11,14}\b.*?\b[il]?cs\b/i.test(r)).length >= 2)
          text = retry.data.text;
        await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
      }
      setOcrText(text);
      rows =
        typeof data.tsv === 'string' && clean.height > 0
          ? groupWordsIntoRows(data.tsv, clean.height)
          : [];
              if (ocrQualityScore(text) < 0.35) {
          for (const deg of [90, 270, 180] as const) {
            setOcrStatus('Photo looks sideways - retrying rotated...');
            const rotated = await rotateBlob(clean.blob, deg);
            const r = await worker.recognize(rotated, {}, { text: true, tsv: true });
            const rText = r.data.text ?? '';
            if (ocrQualityScore(rText) > ocrQualityScore(text)) {
              clean = { blob: rotated, width: clean.height, height: clean.width };
              text = rText; setOcrText(text);
              rows = typeof r.data.tsv === 'string' ? groupWordsIntoRows(r.data.tsv, clean.height) : [];
              if (ocrQualityScore(text) >= 0.35) break;
            }
          }
        }
} catch (error) {
        if(!cloudRead)throw error;
        // The server can still read the full-resolution image when the browser worker fails.
        setOcrStatus('Trying the server reader…');
      }
      setOcrStatus('Matching lines to the catalog…');
      if (!cloudRead && !rows.length && !text.trim()) {
        throw new Error('No text was readable. Try a clearer photo, paste invoice text, or enter the lines manually.');
      }
      let created;
      try { created = await scanInvoice(cloudBlob, undefined, text, rows.length ? rows : undefined); }
      catch (scanErr) {
        if (!cloudRead) throw scanErr;
        let lastErr: unknown = scanErr; created = undefined;
        for (const deg of [90, 270] as const) {
          setOcrStatus('No lines read - retrying photo rotated...');
          try { const cand = await scanInvoice(await rotateBlob(cloudBlob!, deg), undefined, '', undefined); if (!created || scanScore(cand) > scanScore(created)) { if (created?.id) deleteInvoiceDraft(created.id).catch(() => {}); created = cand; } else if (cand?.id) deleteInvoiceDraft(cand.id).catch(() => {}); if (!isGarbledScan(created)) break; } catch (e) { lastErr = e; }
        }
        if (!created) throw lastErr;
      }
      if (cloudRead && created && isGarbledScan(created)) {
      // Server returned a draft but the raw read is garbled (rotated photo):
      // re-OCR at the other rotations and keep the best-scoring draft.
      for (const deg of [90, 270, 180] as const) {
        setOcrStatus('Read looks rotated - retrying photo rotated...');
        try {
          const cand = await scanInvoice(await rotateBlob(cloudBlob!, deg), undefined, '', undefined);
          if (scanScore(cand) > scanScore(created)) {
            if (created?.id) deleteInvoiceDraft(created.id).catch(() => {});
            created = cand;
          } else if (cand?.id) deleteInvoiceDraft(cand.id).catch(() => {});
          if (!isGarbledScan(created)) break;
        } catch { /* keep best draft so far */ }
      }
    }
    setDraft(created);
      // Show the text the server's reader actually used — not the phone's
      // own read, which is only the fallback.
      if (created.rawText) setOcrText(created.rawText);
      setMessage('Draft created from your photo — review each line before posting.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Invoice scan failed.');
    } finally {
      if (worker) {
        try {
          await worker.terminate();
        } catch {
          // Worker already stopped; nothing to do.
        }
      }
      setOcrStatus(null);
      setBusy(false);
    }
  }

  async function handleSample() {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      setDraft(await getSampleInvoice());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the sample invoice.');
    } finally {
      setBusy(false);
    }
  }

  function updateLine(id: string, patch: Partial<InvoiceLine>) {
    setDraft((d) =>
      d ? { ...d, lines: d.lines.map((l) => (l.id === id ? { ...l, ...patch } : l)) } : d,
    );
  }

  async function discardDraft() {
if (!draft || busy) return;
setBusy(true); setError(null);
try { await deleteInvoiceDraft(draft.id); setDraft(null); setMessage('Draft discarded - nothing was posted.'); }
catch (e) { setError(e instanceof Error ? e.message : 'Could not discard draft'); }
finally { setBusy(false); }
  }
  async function handlePost() {
    if (!draft) return;
    const confirmed = draft.lines.filter((l) => l.confirmed);
    if (confirmed.length === 0) {
      setError('Confirm at least one line before posting. Unconfirmed lines are never posted.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const movements = await postInvoiceDraft(draft.id, draft.lines);
      setMessage(`Posted ${movements.length} confirmed line(s) to the ledger as receives.`);
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Posting failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="card">
        <h2>Invoice Scan</h2>
<p className="scan-build">build web {(import.meta as any).env?.VITE_BUILD_COMMIT}</p>
        <button disabled={busy} onClick={async()=>{try{const list=await savedDrafts();setHistory(list);setMessage(list.length?'Select a draft to reopen.':'No saved drafts.')}catch(e){setError(String(e))}}}>Saved drafts</button>
        {history.map(d=><div key={d.id}><button disabled={busy} onClick={async()=>{try{setDraft(await reopenDraft(d.id));setHistory([]);setShowManual(false);setMessage('Reopened saved draft.')}catch(e){setError(String(e))}}}>{d.supplier} · {new Date(d.created_at).toLocaleString()} · {d.id.slice(0,8)}</button></div>)}
        <p className="muted">
          Read a photo on this device for free. Only the extracted text and rows are sent
          to your store for matching. Review each line before posting stock.
        </p>
        <label style={{display: 'block', marginBottom: 12}}>
          <input type="checkbox" checked={cloudRead} disabled={busy}
            onChange={e => { setCloudRead(e.target.checked); try { localStorage.setItem('vsr-cloud-read', e.target.checked ? '1' : '0'); } catch {} }} /> Use cloud reader for this session
          (uploads the photo and may incur provider charges)
        </label>
        {!cloudRead && <label>Photo layout <select value={layout} disabled={busy} onChange={e=>setLayout(e.target.value)}>
          <option value="auto">Automatic</option><option value="united">United case table</option>
          <option value="sams">Sam’s Club receipt</option><option value="exception">7-Eleven exception</option>
        </select></label>}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <label className="primary" style={{ cursor: 'pointer', padding: '9px 14px', borderRadius: 6 }}>
            Take photo
            <input
              type="file"
              accept="image/*"
              capture="environment"
              style={{ display: 'none' }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleFile(f);
                e.target.value = '';
              }}
            />
          </label>
          <label className="secondary" style={{ cursor: 'pointer', padding: '9px 14px', borderRadius: 6 }}>
            Choose file / Photo Library
            <input
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleFile(f);
                e.target.value = '';
              }}
            />
          </label>
          <button className="secondary" onClick={() => void handleSample()} disabled={busy}>
            Load sample invoice
          </button>
          <button className="secondary" onClick={() => setShowManual((v) => !v)} disabled={busy}>
            {showManual ? 'Hide manual entry' : 'Enter lines manually'}
          </button>
          <button className="secondary" onClick={() => setShowPaste((v) => !v)} disabled={busy}>
            {showPaste ? 'Hide paste text' : 'Paste invoice text'}
          </button>
        </div>
        {showPaste && (
          <div style={{ marginTop: 12, borderTop: '1px solid #ddd', paddingTop: 12 }}>
            <p className="muted">
              Your iPhone reads invoices far better than this app's built-in
              reader. Open the photo in Photos, press and hold the text to
              select it all, copy it, and paste it here.
            </p>
            <textarea
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder="Paste the invoice text here…"
              rows={8}
              style={{ width: '100%', boxSizing: 'border-box' }}
            />
            <div style={{ marginTop: 8 }}>
              <button className="primary" onClick={() => void handlePaste()} disabled={busy}>
                Create draft from pasted text
              </button>
            </div>
          </div>
        )}
        {showManual && (
          <div onChange={()=>setVerified(false)} style={{ marginTop: 12, borderTop: '1px solid #ddd', paddingTop: 12 }}>
            {review ? <>
              <h3>Check the photo before creating a draft</h3>
              <p>{review.notes}</p>
              <p>{manualLines.length} rows · {incomplete ? 'Missing quantities or prices' :
                <>Net after discounts ${(reviewCents/100).toFixed(2)}</>}</p>
              <label>Document date <input type="date" value={review.date??''} onChange={e=>setReview({...review,date:e.target.value})}/></label>
              <label> Document total ($) <input type="number" min="0" step="0.01" value={review.total??documentTotal} placeholder="Not read" onChange={e=>setReview({...review,total:e.target.value})}/></label>
              {receipt && !review.total && <p>Calculated from the purchase rows and discounts. Verify the printed total before saving.</p>}
              {receipt && review.total && reviewCents !== Math.round(+review.total*100) &&
                <p className="error">The subtotal scan disagrees with the rows. Compare the calculated net to the printed receipt.</p>}
              <p>Product · UPC · quantity · cost each ($) · discount each ($). Check all fields against the original.</p>
            </> : <p className="muted">
              Use this when the photo cannot be read. Type the lines from the
              invoice — they become a draft, same as a scan, and nothing posts
              until you confirm each line.
            </p>}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
              <input
                type="text"
                placeholder="Supplier, e.g. Red Bull Distribution"
                value={manualSupplier}
                onChange={(e) => setManualSupplier(e.target.value)}
                style={{ flex: '1 1 220px' }}
              />
              <input
                type="text"
                placeholder="Invoice # (optional)"
                value={manualInvoiceNo}
                onChange={(e) => setManualInvoiceNo(e.target.value)}
                style={{ flex: '1 1 140px' }}
              />
            </div>
            {manualLines.map((l, idx) => (
              <div key={idx} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 6 }}>
                <input
                  type="text"
                  placeholder="Product name"
                  value={l.name}
                  onChange={(e) =>
                    setManualLines((rows) =>
                      rows.map((r, i) => (i === idx ? { ...r, name: e.target.value } : r)),
                    )
                  }
                  style={{ flex: '2 1 160px' }}
                />
                <input aria-label="UPC (optional)" placeholder="UPC (optional)" inputMode="numeric"
                  value={l.barcode ?? ''} onChange={e => setManualLines(rows => rows.map((r,i) =>
                    i === idx ? {...r, barcode:e.target.value} : r))} />
                {review && !l.barcode && <label>UPC close-up
                  <input type="file" accept="image/*" disabled={busy} onChange={async e=>{
                    const file=e.target.files?.[0];e.target.value='';if(!file)return;
                    setError(null);setVerified(false);
                    const code=await readCloseup(file).catch(()=> '');
                    if(!code){setError('Could not verify this UPC. Try a sharper close-up of one barcode.');return;}
                    setManualLines(rows=>rows.map(row=>row===l?{...row,barcode:code}:row));setVerified(false);
                  }}/>
                </label>}
                <input
                  type="number"
                  min={0}
                  placeholder="Qty (units)"
                  value={l.qty}
                  onChange={(e) =>
                    setManualLines((rows) =>
                      rows.map((r, i) => (i === idx ? { ...r, qty: e.target.value } : r)),
                    )
                  }
                  style={{ width: 90 }}
                />
                <input
                  type="number"
                  min={0}
                  step={0.01}
                  placeholder="Cost / unit $"
                  value={l.cost}
                  onChange={(e) =>
                    setManualLines((rows) =>
                      rows.map((r, i) => (i === idx ? { ...r, cost: e.target.value } : r)),
                    )
                  }
                  style={{ width: 110 }}
                />
                {review && <input type="number" min={0} step={0.01} aria-label="Discount each" placeholder="Discount $" style={{width:110}}
                  value={l.discount??''} onChange={e=>setManualLines(rows=>rows.map((r,i)=>idx===i?{...r,discount:e.target.value}:r))}/>}
                <button onClick={()=>{setVerified(false);setManualLines(rows=>rows.filter((_,i)=>i!==idx));}}>Remove</button>
              </div>
            ))}
            {review && <label><input type="checkbox" checked={verified} onChange={e=>{e.stopPropagation();setVerified(e.target.checked);}}/> I checked all items, units, UPCs, discounts and prices against the original.</label>}
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button
                className="secondary"
                onClick={() => {setVerified(false);setManualLines((rows) => [...rows, { name: '', qty: '', cost: '' }]);}}
              >
                + Add line
              </button>
              {review && <button disabled={busy} onClick={()=>void handleManual(true)}>Save draft for later review</button>}
              <button className="primary" onClick={() => void handleManual()} disabled={busy || (!!review && !verified)}>
                Create draft from these lines
              </button>
            </div>
          </div>
        )}
        {busy && ocrStatus && <p className="muted">{ocrStatus}</p>}
        {error && <p className="error">{error}</p>}
        {message && <p>{message}</p>}
        {ocrText && (
          <details style={{ marginTop: 12 }}>
            <summary>What was read from the photo</summary>
            <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{ocrText}</pre>
          </details>
        )}
      </div>

      {draft && (
        <div className="card">
          <h2>
              Draft - {draft.supplier || 'Invoice'} · {draft.id.slice(0,8)}
            <p className="muted">{'Supplier: ' + (draft.supplier || '-') + ' | Date: ' + (draft.invoiceDate || '-') + ' | Invoice #: ' + (draft.invoiceNumber || '-') + ' | Subtotal: ' + (draft.subtotalCents !== undefined ? '$' + (draft.subtotalCents/100).toFixed(2) : '-') + ' | Tax: ' + (draft.taxCents !== undefined ? '$' + (draft.taxCents/100).toFixed(2) : '-') + ' | Total: ' + (draft.savingsCents && (draft.subtotalCents !== undefined && !(draft.totalCents!==undefined&&Math.abs(draft.totalCents-(draft.subtotalCents-(draft.savingsCents||0)+(draft.taxCents||0)+(draft.surchargeCents||0)))>100&&Math.abs(draft.totalCents-draft.subtotalCents)>100)) ? '$' + ((draft.subtotalCents-(draft.savingsCents||0)+(draft.taxCents||0)+(draft.surchargeCents||0))/100).toFixed(2) : draft.totalCents !== undefined ? '$' + (draft.totalCents/100).toFixed(2) : '-')}</p>
            </h2>
          <button onClick={()=>{setDraft(null);setMessage('Draft remains saved.');setOcrText(null)}}>Close saved draft</button>
          {draft?.reader && <p className='muted'>Reader used: {draft.reader === 'phone' ? 'phone (device OCR)' : draft.reader === 'vision' ? 'cloud (Google Vision)' : 'cloud (OpenAI)'}</p>} {draft?.reader === 'phone' && (
              <p className="error" style={{ marginTop: 8 }}>
                This was read on your phone, not by the cloud reader — the
                photo could not be read on the server, so check every line
                carefully before posting.
              </p>
            )}
            {draft.debug && <div style={{fontSize:12,opacity:.85}}>Debug build {draft.debug.build} path {draft.debug.path} reader {draft.debug.reader} finalize:{String(!!draft.debug.finalize)} candidates {JSON.stringify({...draft.debug.candidates,candidateTotals:[...new Map(((draft.debug.candidates as any)?.candidateTotals??[]).map((c:any)=>[c.kind+'|'+c.amountCents+'|'+c.label,c])).values()]})} rawHeader {JSON.stringify(draft.debug.rawHeader)}</div>}<p>{draft.lines.length} rows · Discounts ${((draft.savingsCents||0)/100).toFixed(2)} · Net of priced rows ${draft.lines.reduce((s,l)=>s+l.cost*l.qty,0).toFixed(2)}</p>
          {draft.warnings && draft.warnings.length > 0 && (
            <div className="notice">
              <strong>Check before posting:</strong>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                {draft.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}
          {draft.reconciliation && !draft.reconciliation.matches && (
            <p className="error">
              These lines do not add up to the invoice totals — check every
              line before posting. Lines total $
              {(draft.reconciliation.linesTotalCents / 100).toFixed(2)} for{' '}
              {draft.reconciliation.linesUnits} units
              {draft.reconciliation.expectedTotalCents !== null &&
                `, but the invoice says $${(draft.reconciliation.expectedTotalCents / 100).toFixed(2)}`}
              {draft.reconciliation.expectedUnits !== null &&
                ` and ${draft.reconciliation.expectedUnits} units delivered`}
              . The photo was probably misread.
            </p>
          )}
          <table>
            <thead>
              <tr>
                <th>Confirm</th>
                <th>Barcode / Description</th>
                <th>Qty</th>
                <th>Net cost each</th>
                <th>Supplier</th>
                <th>Match</th>
              </tr>
            </thead>
            <tbody>
              {draft.lines.map((l) => {
                const matched = Boolean(l.matchedProductId);
                return (
                  <tr key={l.id}>
                    <td>
                      <input
                        type="checkbox"
                        checked={l.confirmed}
                        disabled={!matched}
                        title={matched ? 'Confirm this line' : 'Unmatched lines cannot be confirmed or posted'}
                        onChange={(e) => updateLine(l.id, { confirmed: e.target.checked })}
                        aria-label={`Confirm line ${l.description}`}
                      />
                    </td>
                    <td>
                      <div>{l.description}</div>
                      <div className="muted">{l.printedCode || l.barcode || '—'}</div>
                    </td>
                    <td>
                      <input
                        type="number"
                        min={0}
                        value={l.qty}
                        style={{ width: 70 }}
                        onChange={(e) => updateLine(l.id, { qty: Number(e.target.value) })}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min={0}
                        step={0.01}
                        value={l.missingPrice?'':l.cost}
                        disabled={l.missingPrice}
                        placeholder="Unpriced"
                        style={{ width: 80 }}
                        onChange={(e) => updateLine(l.id, { cost: Number(e.target.value) })}
                      />
                      {!!l.discountCents && <div>Gross ${(l.cost+l.discountCents/100).toFixed(2)} · Discount ${(l.discountCents/100).toFixed(2)}</div>}
                    </td>
                    <td>
                      <input
                        type="text"
                        value={l.supplier}
                        style={{ width: 120 }}
                        onChange={(e) => updateLine(l.id, { supplier: e.target.value })}
                      />
                    </td>
                    <td>
                      {matched ? (
                        <span className="badge new">{l.matchedProductName ?? 'Matched'}</span>
                      ) : (
                        <span className="badge no-match">NO MATCH — ADD OR SKIP</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="muted">
            Unmatched lines are flagged NO MATCH — ADD OR SKIP: they cannot be
            confirmed or posted (the checkbox is disabled). Check the UPC before adding a product. A different barcode cannot be matched by name. Correct the invoice and rescan, or skip the line.
          </p>
          {confirmingDiscard ? (<><span>Discard this draft? </span><button type="button" className="danger" disabled={busy} onClick={() => { setConfirmingDiscard(false); void discardDraft(); }}>Yes, discard</button><button type="button" disabled={busy} onClick={() => setConfirmingDiscard(false)}>Keep draft</button></>) : (<button type="button" className="danger" disabled={busy} onClick={() => setConfirmingDiscard(true)}>Discard draft</button>)}
<button className="primary" onClick={() => void handlePost()} disabled={busy || draft.lines.filter((l) => l.confirmed).length === 0}>
            {busy ? 'Posting…' : 'Post confirmed lines only'}
          </button>
        </div>
      )}
    </div>
  );
}
