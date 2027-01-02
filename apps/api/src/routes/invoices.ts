import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { readInvoiceWithVisionTiled } from '../vision';
import { readInvoiceWithOpenAi } from '../openai';
import {
  cleanInvoiceLines, capDiscountsToSavings,
  dedupeVisionLines, liveTotalCents, resolveTotalCents, finalizeLiveInvoice, shouldUseVisionCandidate, mergeParsedHeader, pricedLineCount, lineSetScore, supplementInvoiceLines, selectFinalLines,
  confirmLines,
  createDraft,
  extractInvoiceDate,
  extractInvoiceHeader, mergeInvoiceHeader, repairLiveCandidate,
  InvoiceDraft,
  invoiceWarnings,
  matchInvoiceLines,
  type DuplicateInvoice,
  type MatchedInvoiceLine,
  beverageRows, parseOcrRows, parseOcrText, parseVisionInvoice,
  plausibleInvoiceNumber,
  reconcileInvoice,
  SampleInvoiceProvider,
  TextOcrProvider,
} from '../invoice';
import { isUuid, resolveStoreId, withTransaction } from '../db';
import { requireRowStore } from '../auth';

const scanSchema = z.object({
  storeId: z.string().uuid(),
  /** Cleaned photo (PNG) sent by the browser — read by Vision/OpenAI on the
   * server. The browser sends the cleaned image, not the original file:
   * an iPhone photo is HEIC, which Vision cannot read (v0.1.12). */
  imageBase64: z.string().optional(), imageStripsBase64: z.array(z.string()).max(6).optional(),
  /** OCR text read from the photo by Tesseract.js in the browser. */
  ocrText: z.string().optional(),
  /** Rows rebuilt from Tesseract word positions (see InvoiceScan). */
  ocrRows: z.array(z.string()).optional(),
});

const confirmSchema = z.object({
  lineIds: z.array(z.string().uuid()).min(1),
});

/**
 * Accuracy warnings for a draft (v0.4.0): duplicate invoice number,
 * unmatched lines, zero costs, unit costs far from catalog cost.
 * Advisory only — confirming stays a human decision.
 */
async function draftWarnings(
  pool: Pool,
  draft: { id: string; supplier: string; invoiceNumber: string },
  matched: ReadonlyArray<MatchedInvoiceLine>,
  catalog: ReadonlyArray<{ id: string; name: string; cost_cents: number }>,
): Promise<string[]> {
  let duplicate: DuplicateInvoice | null = null;
  if (draft.invoiceNumber) {
    const { rows } = await pool.query(
      `SELECT supplier, invoice_number, status, created_at
         FROM invoice_scans
        WHERE invoice_number = $1
          AND lower(supplier) = lower($2)
          AND id <> $3::uuid
          AND status <> 'void'
        ORDER BY created_at DESC
        LIMIT 1`,
      [draft.invoiceNumber, draft.supplier, draft.id],
    );
    if (rows.length > 0) {
      duplicate = {
        supplier: rows[0].supplier,
        invoiceNumber: rows[0].invoice_number,
        status: rows[0].status,
        createdAt: rows[0].created_at,
      };
    }
  }
  const catalogById = new Map(
    catalog.map((c) => [c.id, { name: c.name, costCents: c.cost_cents }]),
  );
  return invoiceWarnings(matched, catalogById, duplicate);
}

export function invoicesRouter(pool: Pool): Router {
  const router = Router();

  // GET /api/invoices?storeId= — list invoice scans (drafts included).
  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawStoreId =
        typeof req.query.storeId === 'string' ? req.query.storeId : null;
      const storeId = rawStoreId ? await resolveStoreId(pool, rawStoreId, req.user?.companyId) : null;
      if (rawStoreId && !storeId) {
        res.status(404).json({ error: 'Store not found' });
        return;
      }
      const { rows } = await pool.query(
        storeId
          ? `SELECT id, store_id, supplier, invoice_number, status, created_at, updated_at
               FROM invoice_scans WHERE store_id = $1::uuid ORDER BY created_at DESC`
          : `SELECT id, store_id, supplier, invoice_number, status, created_at, updated_at
               FROM invoice_scans ORDER BY created_at DESC`,
        storeId ? [storeId] : [],
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/invoices/sample — the fixed Core-Mark sample invoice as a
   * persisted DRAFT (same flow as a scan, no photo). Draft-only: nothing
   * posts until lines are confirmed via POST /invoices/:id/confirm.
   * Must be registered before GET /:id so 'sample' is not read as an id.
   */
  router.get('/sample', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requested = typeof req.query.storeId === 'string' ? req.query.storeId : null;
      const storeId = requested
        ? await resolveStoreId(pool, requested, req.user?.companyId)
        : (
            await pool.query(
              `SELECT id FROM stores WHERE company_id = $1::uuid ORDER BY code LIMIT 1`,
              [req.user?.companyId],
            )
          ).rows[0]?.id;
      if (!storeId) {
        res.status(404).json({ error: 'Store not found' });
        return;
      }
      const extracted = await new SampleInvoiceProvider().extract('');
      const { rows: catalog } = await pool.query(
        `SELECT id, name, barcode, cost_cents FROM products WHERE company_id = $1::uuid`,
        [req.user?.companyId],
      );
    const matched = matchInvoiceLines(extracted.lines, catalog);
      const draft = await withTransaction(async (client) => {
        const { rows: scans } = await client.query(
          `INSERT INTO invoice_scans (store_id, supplier, invoice_number, status, raw)
           VALUES ($1, $2, $3, 'draft', $4) RETURNING id`,
          [storeId, extracted.supplier, extracted.invoiceNumber, JSON.stringify(extracted)],
        );
        const scanId: string = scans[0].id;
        const draftShape = createDraft({
          id: scanId,
          storeId,
          supplier: extracted.supplier,
          invoiceNumber: extracted.invoiceNumber,
          invoiceDate: extracted.invoiceDate,
          subtotalCents: extracted.subtotalCents,
          taxCents: extracted!.taxCents,
          surchargeCents: extracted.surchargeCents,
          totalCents: resolveTotalCents(extracted.totalCents, extracted.expectedTotalCents, extracted),
          lines: matched,
        });
        for (const line of matched) {
          await client.query(
            `INSERT INTO invoice_lines
               (invoice_scan_id, product_id, name, barcode, qty, unit_cost_cents, discount_cents, status, confirmed)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE)`,
            [scanId, line.productId, line.name, line.barcode ?? null, Math.min(100000, Math.max(0, Math.round(line.qty || 0))), Math.min(500000, Math.max(0, Math.round(line.unitCostCents || 0))), line.discountCents ?? 0, line.status],
          );
        }
        return draftShape;
      }, pool);
      const { rows: lines } = await pool.query(
        `SELECT id, product_id, name, barcode, qty, unit_cost_cents, discount_cents, status, confirmed
           FROM invoice_lines WHERE invoice_scan_id = $1 ORDER BY created_at`,
        [draft.id],
      );
      res.status(201).json({
        ...draft,
        lines,
        warnings: await draftWarnings(pool, draft, matched, catalog),
      });
    } catch (err) {
      next(err);
    }
  });

const manualSchema = z.object({
  invoiceDate: z.iso.date().optional(),
  totalCents: z.number().int().nonnegative().optional(),
  subtotalCents: z.number().int().nonnegative().optional(),
  storeId: z.string().uuid(),
  supplier: z.string().min(1).max(120),
  invoiceNumber: z.string().max(60).optional().default(''),
  lines: z
    .array(
      z.object({
        name: z.string().min(1).max(120),
        barcode: z.string().regex(/^\d{12}$/).optional(),
        qty: z.number().int().min(0), discountCents:z.number().int().nonnegative().optional(), missingPrice:z.boolean().optional(), printedCode:z.string().regex(/^\d{12,14}$/).optional(),
        unitCostCents: z.number().int().min(0),
      }),
    )
    .min(1)
    .max(100),
});

/**
 * POST /api/invoices/manual — type the invoice lines in by hand when OCR
 * cannot read a photo. Same draft-only flow as a scan: nothing posts until
 * lines are confirmed via POST /invoices/:id/confirm.
 */
router.post('/manual', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = manualSchema.parse(req.body);
    const store = await pool.query(`SELECT id FROM stores WHERE id = $1`, [body.storeId]);
    if (store.rows.length === 0) {
      res.status(404).json({ error: 'Store not found' });
      return;
    }
    const { rows: catalog } = await pool.query(
      `SELECT id, name, barcode, cost_cents FROM products WHERE company_id = $1::uuid`,
        [req.user?.companyId],
    );
    const finalizeLinesBefore = body.lines.length;
    const finalizedManual = finalizeLiveInvoice({ supplier: body.supplier, totalCents: body.totalCents, taxCents: 0, lines: cleanInvoiceLines(body.lines) } as any, null as any);
    body.lines = (finalizedManual.lines || []) as typeof body.lines;
    if (finalizedManual.totalCents) body.totalCents = finalizedManual.totalCents;
    const netCents = body.lines.reduce((sum, l) => sum + l.qty * l.unitCostCents - (l.discountCents ?? 0), 0); if (netCents > 0 && (!body.totalCents || body.totalCents < netCents * 0.5)) body.totalCents = netCents; const matched = matchInvoiceLines(body.lines, catalog);
    const details: Record<string,unknown> = {};
    matched.forEach((line,i)=>{if(!line.qty || body.lines[i].missingPrice){line.productId=null;line.status='unmatched';}});
    const draft = await withTransaction(async (client) => {
      const { rows: scans } = await client.query(
        `INSERT INTO invoice_scans (store_id, supplier, invoice_number, status, raw)
         VALUES ($1, $2, $3, 'draft', $4) RETURNING id`,
        [
          body.storeId,
          body.supplier,
          body.invoiceNumber,
          JSON.stringify({ ...body, source: 'manual' }),
        ],
      );
      const scanId: string = scans[0].id;
      const draftShape = createDraft({
        id: scanId,
        storeId: body.storeId,
        supplier: body.supplier,
        invoiceNumber: body.invoiceNumber,
        invoiceDate: body.invoiceDate,
        totalCents: body.totalCents,
        subtotalCents: body.subtotalCents,
        lines: matched,
      });
      for (const [index,line] of matched.entries()) {
        const inserted=await client.query(
          `INSERT INTO invoice_lines
             (invoice_scan_id, product_id, name, barcode, qty, unit_cost_cents, discount_cents, status, confirmed)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE) RETURNING id`,
          [scanId, line.productId, line.name, line.barcode ?? null, line.qty, line.unitCostCents, (line as any).discountCents ?? 0, line.status],
        );
        const {missingPrice,discountCents,printedCode}=body.lines[index];
        details[inserted.rows[0].id]={missingPrice,discountCents,printedCode,index};
      }
      await client.query('UPDATE invoice_scans SET raw=$1 WHERE id=$2',[JSON.stringify({...body,details,source:'manual'}),scanId]);
      return draftShape;
    }, pool);
    const { rows: lines } = await pool.query(
      `SELECT id, product_id, name, barcode, qty, unit_cost_cents, discount_cents, status, confirmed
         FROM invoice_lines WHERE invoice_scan_id = $1 ORDER BY created_at`,
      [draft.id],
    );
    res.status(201).json({
        ...draft,
        lines:lines.map(l=>({...l,...(details[l.id] as object)})),
        warnings: await draftWarnings(pool, draft, matched, catalog),
      debug: { build: process.env.RENDER_GIT_COMMIT?.slice(0, 7) || process.env.GIT_COMMIT?.slice(0, 7) || 'dev', path: '/api/invoices/manual', reader: 'manual', finalize: true, finalizeLinesBefore, finalizeLinesAfter: body.lines.length },
      });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid manual invoice', details: err.issues });
      return;
    }
    next(err);
  }
});

  // GET /api/invoices/:id — draft with its lines.
  router.get('/:id', requireRowStore(pool, 'invoice_scans', { param: 'id' }), async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: 'Invoice not found' });
        return;
      }
      const { rows: scans } = await pool.query(
        `SELECT id, store_id, supplier, invoice_number, status, created_at, updated_at, raw
           FROM invoice_scans WHERE id = $1::uuid`,
        [req.params.id],
      );
      if (scans.length === 0) {
        res.status(404).json({ error: 'Invoice not found' });
        return;
      }
      const { rows: lines } = await pool.query(
        `SELECT id, product_id, name, barcode, qty, unit_cost_cents, discount_cents, status, confirmed
           FROM invoice_lines WHERE invoice_scan_id = $1 ORDER BY created_at`,
        [req.params.id],
      );
      const { rows: catalog } = await pool.query(
        `SELECT id, name, barcode, cost_cents FROM products WHERE company_id = $1::uuid`,
        [req.user?.companyId],
      );
      const warnings = await draftWarnings(
        pool,
        {
          id: scans[0].id,
          supplier: scans[0].supplier ?? '',
          invoiceNumber: scans[0].invoice_number ?? '',
        },
        lines.map((l) => ({
          name: l.name,
          barcode: l.barcode ?? undefined,
          qty: l.qty,
          unitCostCents: l.unit_cost_cents,
          status: l.status,
          productId: l.product_id,
          matchReason: '',
        })),
        catalog,
      );
      const raw=scans[0].raw;
      delete scans[0].raw;
      const rawHeader = typeof raw==='string'?JSON.parse(raw):raw??{};
      if(rawHeader.details){
        for(const line of lines) Object.assign(line,rawHeader.details[line.id]);
        lines.sort((a,b)=>a.index-b.index);
      }
    res.json({ ...scans[0], invoiceDate: rawHeader.invoiceDate, subtotalCents: rawHeader.subtotalCents, taxCents: rawHeader.taxCents, surchargeCents: rawHeader.surchargeCents ?? (rawHeader.candidateTotals??[]).find((c:any)=>/surcharge|fuel/i.test(String(c?.kind??"")+" "+String(c?.label??"")))?.amountCents, savingsCents: rawHeader.savingsCents, expectedTotalCents: resolveTotalCents(rawHeader.totalCents, rawHeader.expectedTotalCents, {...rawHeader, lines}), candidateTotals: rawHeader.candidateTotals, totalCents: resolveTotalCents(rawHeader.totalCents, rawHeader.expectedTotalCents, {...rawHeader, lines}), lines, warnings });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/invoices/scan — OCR an invoice into a DRAFT.
   * Nothing posts to the ledger here. The response is the draft; a human
   * must confirm lines (POST /invoices/:id/confirm) before any stock moves.
   */
  router.post('/scan', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = scanSchema.parse(req.body);

      const store = await pool.query(`SELECT id FROM stores WHERE id = $1`, [body.storeId]);
      if (store.rows.length === 0) {
        res.status(404).json({ error: 'Store not found' });
        return;
      }

      const provider = new TextOcrProvider();
      let extracted: Awaited<ReturnType<typeof provider.extract>> | undefined;
      let reconText = body.ocrText ?? ''; let visionText=''; const cand={openai:0,vision:0,phone:0,exception:0,final:0}; let rawHeader:any=null; let visionBestLines:any[]=[];
      // Which reader produced the draft — shown in the UI so a phone-reader
      // fallback is never mistaken for an exact cloud read (v0.1.12: an
      // iPhone HEIC photo silently fell back to the phone reader and the
      // user got a garbage draft while being told the scan worked).
      let reader: 'openai' | 'vision' | 'phone' = 'phone';
      // The grouped rows the winning reader produced — returned in the
      // response so a bad draft can be traced to its rows (v0.1.14: the
      // first line lost its "8.4OZ" and the rows show where it went).
      let rows: string[] | undefined;
      // OpenAI's own totals, when the vision model read them — more
      // reliable than scraping them out of OCR text.
      let reconOverride: { expectedTotalCents: number | null; expectedUnits: number | null } | null = null;
      try {
        // Exact-details path, first choice: GPT-4o vision on the server.
        // The phone's built-in reader (Tesseract) was tested every way on
        // the user's Red Bull invoice and never got all 6 lines right.
        // Any OpenAI failure falls back to the next reader, never fails
        // the scan outright.
        const openAiKey = process.env.OPENAI_API_KEY;
        if (body.imageBase64 && openAiKey) {
          try {
            const ai = await readInvoiceWithOpenAi(body.imageBase64, openAiKey);
            if (ai.lines.length > 0) {
              extracted = {
                supplier: ai.supplier,
                invoiceNumber: ai.invoiceNumber, invoiceDate: ai.invoiceDate, subtotalCents: ai.subtotalCents, taxCents: ai.taxCents, totalCents: resolveTotalCents(ai.totalCents, ai.expectedTotalCents), surchargeCents: ai.surchargeCents, savingsCents: (ai as any).savingsCents, grandTotalCents: (ai as any).grandTotalCents, lines: ai.lines,
              };
              reader = 'openai'; cand.openai=extracted?.lines?.length??0;
              reconOverride = {
                expectedTotalCents: ai.expectedTotalCents,
                expectedUnits: ai.expectedUnits,
              };
            }
          } catch (e) {
            console.warn('[invoice] OpenAI read failed, falling back:', e);
          }
        }
        // Exact-details path, second choice: Google Cloud Vision.
        const visionKey = process.env.GOOGLE_VISION_API_KEY;
    if (body.imageBase64 && visionKey) {
      try {
        const vision = await readInvoiceWithVisionTiled(body.imageBase64, body.imageStripsBase64, visionKey);
        visionText=vision.text??''; const visionParsed = parseVisionInvoice(vision.text /* strip OCR is a separate candidate; merging it here ballooned vision rows */ + ''.concat('\n'), vision.rows); cand.vision=visionParsed.lines.length; visionBestLines=visionParsed.lines; (cand as any).strips=(vision as any).debug ?? null; (cand as any).visionTotal=visionParsed.totalCents ?? null; (cand as any).visionSum=visionParsed.lines.reduce((x:number,l:any)=>x+Math.round((l.qty||1)*(l.unitCostCents||0)),0);
        const visionLines = visionParsed.lines;
        if (visionLines.length > 0) {
          const visionScore = lineSetScore(cleanInvoiceLines(visionLines), visionParsed.totalCents ?? undefined);
          const currentScore = extracted ? lineSetScore(cleanInvoiceLines(extracted.lines), extracted.totalCents ?? undefined) : -Infinity;
          if (!extracted || shouldUseVisionCandidate(currentScore, extracted.lines?.length ?? 0, visionScore, visionLines.length, vision.text ?? '')) {
            extracted = mergeParsedHeader(extracted ?? {}, { ...visionParsed, lines: visionLines }) as typeof extracted; if(extracted) extracted.totalCents=resolveTotalCents(extracted.totalCents, extracted.expectedTotalCents, extracted);
            reconText = [vision.text, vision.stripText].filter(Boolean).join('\n'); if(vision.stripText&&extracted){const sp=parseVisionInvoice(vision.stripText,[]); extracted.lines=supplementInvoiceLines(extracted.lines,sp.lines,{invoiceTotalCents:Math.max(extracted.totalCents??0,sp.totalCents??0)||undefined}); extracted.surchargeCents=extracted.surchargeCents??sp.surchargeCents; extracted.totalCents=resolveTotalCents(extracted.totalCents,extracted.expectedTotalCents,extracted);} reader = 'vision'; rows = vision.rows;
          } else if (extracted) {
            extracted = mergeParsedHeader({ ...visionParsed }, { ...extracted }) as typeof extracted; const stripParsed = vision.stripText ? parseVisionInvoice(vision.stripText, []) : null; extracted.lines = supplementInvoiceLines(extracted.lines, [...visionLines, ...(stripParsed?.lines ?? [])], { invoiceTotalCents: Math.max(extracted.totalCents ?? 0, visionParsed.totalCents ?? 0, stripParsed?.totalCents ?? 0) || undefined }); if (!extracted.surchargeCents) extracted.surchargeCents = visionParsed.surchargeCents ?? stripParsed?.surchargeCents; extracted.totalCents = resolveTotalCents(extracted.totalCents, extracted.expectedTotalCents, extracted); reconText = [vision.text, vision.stripText].filter(Boolean).join('\n') || reconText;
          }
        }
      } catch (e) { console.warn('[invoice] Vision read failed, falling back to phone OCR:', e); }
    }
        if (!extracted) {
          // Rows rebuilt from word positions read the table far better than
          // plain OCR text, which scatters a row's fields across lines.
          // Fall back to plain text when no rows were sent.
          if (body.ocrRows && body.ocrRows.length > 0) {
            const rowsText = body.ocrRows.join('\n');
            const plain = body.ocrText ?? '';
            const plainBeverage = beverageRows(plain.split(/\r?\n/)); const plainItems = plainBeverage?.length ? plainBeverage : null;
            const groupedBeverage = beverageRows(body.ocrRows); const grouped = groupedBeverage?.length ? groupedBeverage : null;
            const usePlain = plainItems !== null && plainItems.length >= (grouped?.length ?? 0);
            const selected = usePlain ? plain : rowsText;
            extracted = {
              ...extractInvoiceHeader(selected),
              lines: usePlain ? plainItems! : grouped ?? parseOcrRows(body.ocrRows),
            };
            reconText = selected;
            rows = selected.split(/\r?\n/);
            if (!extracted.lines.length && plain.trim() && !grouped && !plainItems) {
              extracted = parseOcrText(plain);
              reconText = plain;
              rows = plain.split(/\r?\n/);
            }
            if (extracted!.lines.length === 0) {
              throw new Error(
                'No invoice lines could be read from this photo. Try a closer, well-lit shot of the full invoice, or enter the lines manually.',
              );
            }
          } else {
            // Real scans must carry OCR text from the browser. A photo with no
            // readable text is a 422, never the demo invoice: the old
            // OCR_PROVIDER=sample path returned the fixed Core-Mark sample for
            // every photo, which is why real invoices "scanned" as sample data.
            extracted = await provider.extract(body.ocrText ?? '');
          }
        }
      } catch (e) {
        res.status(422).json({
          error: e instanceof Error ? e.message : 'Could not read this invoice photo.',
        });
        return;
      }

      const { rows: catalog } = await pool.query(
        `SELECT id, name, barcode, cost_cents FROM products WHERE company_id = $1::uuid`,
        [req.user?.companyId],
      );
      // Sam's regression: AI/vision may return only garbage $0 header
    // fragments; that must not block OCR receipt items. Supplement from
    // phone OCR whenever priced lines are implausibly few.
    const current = extracted; if (current && pricedLineCount(cleanInvoiceLines(current.lines.map((l: any) => ({ ...l })), { invoiceTotalCents: current.totalCents })) <= 3) {
      const phoneRows: string[] = Array.isArray((body as any).ocrRows) && (body as any).ocrRows.length
        ? (body as any).ocrRows.map(String)
        : String((body as any).ocrText ?? '').split(/\r?\n/);
      if (phoneRows.some((r) => r.trim()) && !(body.ocrRows?.length && reconText === body.ocrText && reconText !== phoneRows.join('\n'))) {
        let extra:any={lines:[]}; try{extra=parseOcrText(phoneRows.join('\n'));}catch{}
        if (extra.lines.length) {
          extracted = { ...current, invoiceDate: current.invoiceDate ?? extra.invoiceDate,
            subtotalCents: current.subtotalCents ?? extra.subtotalCents,
            taxCents: current.taxCents ?? extra.taxCents,
            totalCents: current.totalCents ?? extra.totalCents,
            supplier: current.supplier ?? extra.supplier,
            invoiceNumber: current.invoiceNumber ?? extra.invoiceNumber,
            lines: supplementInvoiceLines(current.lines as any, extra.lines as any, { invoiceTotalCents: Math.max(current.totalCents || 0, extra.totalCents || 0) || undefined }) } as any;
        }
      }
    }
      const rawTexts=[visionText,reconText,body.ocrText??'',(body.ocrRows??[]).join('\n')].filter(Boolean);
    for(const t of rawTexts){ const h=extractInvoiceHeader(t); if(h&&(h.totalCents||h.supplier)){if(!rawHeader||(h.totalCents??0)>(rawHeader.totalCents??0))rawHeader={...(rawHeader||{}),...h} as any;else rawHeader={...h,...rawHeader} as any;for(const k of ['grandTotalCents','surchargeCents','taxCents','subtotalCents','savingsCents','totalCents']){const v=Math.max(Number((rawHeader as any)[k]||0),Number((h as any)[k]||0));if(v)(rawHeader as any)[k]=v;}const _ct=[...((rawHeader as any).candidateTotals||[]),...((h as any).candidateTotals||[])];if(_ct.length)(rawHeader as any).candidateTotals=_ct;} if(extracted) extracted=mergeInvoiceHeader(extracted as any,h) as typeof extracted; }
    const pricedNow=cleanInvoiceLines(extracted?.lines??[],{invoiceTotalCents:extracted?.totalCents}).filter((l:any)=>l.qty>0&&(l.unitCostCents>0||l.lineTotalCents>0||l.totalCents>0)).length; const netNow=cleanInvoiceLines(extracted?.lines??[],{invoiceTotalCents:extracted?.totalCents}).reduce((a:number,l:any)=>a+((l.qty||1)*(l.unitCostCents||0)-(l.discountCents||0)),0);
    if(pricedNow<=3||(pricedNow<=6&&(extracted?.totalCents??0)>0&&netNow<(extracted!.totalCents??0)*0.7)){ for(const t of rawTexts){ let p:any; try{p=parseOcrText(t);}catch{continue;} cand.exception=Math.max(cand.exception,p.lines.length); cand.phone=Math.max(cand.phone,p.lines.length); const pp=p.lines.filter((l:any)=>l.qty>0&&(l.unitCostCents>0||l.totalCents>0)).length; if(pp>pricedNow||(pricedNow<=3&&cleanInvoiceLines(p.lines as any).length>=Math.max(8,pricedNow*3))){ extracted={...(extracted??{}),...p,lines:p.lines,totalCents:(cand as any).visionTotal||extracted?.totalCents||p.totalCents} as typeof extracted; reader=(reader+'+raw-fallback') as typeof reader; break; } } }
if (!extracted) throw new Error('no invoice lines extracted');
    if(visionBestLines.length) extracted.lines=selectFinalLines(visionBestLines as any, extracted.lines as any, extracted.totalCents??0); finalizeLiveInvoice(repairLiveCandidate(extracted, rawHeader, rawTexts), rawHeader); extracted!.lines = cleanInvoiceLines(extracted!.lines, { invoiceTotalCents: extracted!.totalCents, subtotalCents: extracted!.subtotalCents, taxCents: extracted!.taxCents, savingsCents: (extracted as any).savingsCents }); extracted!.lines=dedupeVisionLines(extracted!.lines as any); cand.final=extracted!.lines.length; const netC=(extracted!.lines as any[]).reduce((s,l)=>s+(l.qty*l.unitCostCents-(l.discountCents??0)),0); const savC=(extracted!.lines as any[]).reduce((s,l)=>s+(l.discountCents??0),0); if((!extracted!.totalCents||extracted!.totalCents===savC||(rawHeader?.totalCents??0)>extracted!.totalCents*1.02)&&rawHeader?.totalCents>(extracted!.totalCents??0)) extracted!.totalCents=(()=>{const _gc=[Number(rawHeader.totalCents||0),Number((rawHeader as any).grandTotalCents||0),...(((rawHeader as any).candidateTotals||[]).filter((c:any)=>c?.kind==='grand').map((c:any)=>Number(c.amountCents||0)))].filter((v:number)=>v>0);const _net=(extracted!.lines||[]).reduce((s:number,l:any)=>s+Math.max(0,Math.round(Number(l.qty||1)*Number(l.unitCostCents||0))-Number(l.discountCents||0)),0);return _gc.length&&_net>0?([..._gc].reverse().find((v:number)=>v>=Math.max(..._gc)*0.5)??_gc[_gc.length-1]):Math.max(..._gc,0);})(); else if(netC>0&&(Math.abs((extracted!.totalCents??0)-netC)<=100||(extracted!.totalCents??0)<netC*0.5||(rawHeader as any)?.grandTotalCents||(extracted as any).grandTotalCents)) extracted!.totalCents=liveTotalCents(netC, extracted as any, rawHeader); if(!extracted!.supplier&&rawHeader?.supplier) extracted!.supplier=rawHeader.supplier;
    extracted!.lines = dedupeVisionLines(extracted!.lines as any);
      const savH=(extracted as any).savingsCents??rawHeader?.savingsCents??savC;extracted!.lines=capDiscountsToSavings(extracted!.lines,savH);(extracted as any).savingsCents=savH;let netEff=netC+savC-savH;if(false&&savH>0&&savC<savH&&(Math.abs(netC-(extracted!.subtotalCents||rawHeader?.subtotalCents||netC))<=100||Math.abs(netC+savH-(extracted!.subtotalCents||rawHeader?.subtotalCents||netC))<=100||Math.abs(netC+(extracted!.taxCents??0)-(extracted!.totalCents??0))<=100)&&extracted!.lines.length){const li=extracted!.lines.reduce((bi:number,l:any,i:number,arr:any[])=>((l.qty||1)*(l.unitCostCents||0)>((arr[bi].qty||1)*(arr[bi].unitCostCents||0))?i:bi),0); (extracted!.lines[li]! as any).discountCents=((extracted!.lines[li]! as any).discountCents??0)+savH; const alreadyNetRoute=Math.abs(netC-(extracted!.subtotalCents||rawHeader?.subtotalCents||0))<=100||Math.abs(netC-((extracted!.totalCents||0)-(extracted!.taxCents||0)-((extracted as any).surchargeCents||0)))<=100; if(alreadyNetRoute){ const bl=extracted!.lines[li] as any; const gross=(bl.qty||1)*(bl.unitCostCents||0)+savH; bl.totalCents=gross; bl.unitCostCents=Math.round(gross/(bl.qty||1)); netEff=netC; } else netEff=netC-savH;} if(netEff>0&&savH>0){ const expTot=netEff+(extracted!.taxCents??0)+((extracted as any).surchargeCents??0); if(savC===0&&netEff<netC&&((extracted!.totalCents??0)??0)>expTot&&((extracted!.totalCents??0)??0)-expTot<=savH+100)extracted!.totalCents=expTot;} if(netEff>0&&!extracted!.subtotalCents)extracted!.subtotalCents=netEff; if(savC>savH&&savH>0&&extracted!.subtotalCents&&(extracted!.totalCents??0)<extracted!.subtotalCents-savH+(extracted!.taxCents||0)+(extracted!.surchargeCents||0)-100)extracted!.totalCents=extracted!.subtotalCents-savH+(extracted!.taxCents||0)+(extracted!.surchargeCents||0);if(savC===savH&&(extracted!.subtotalCents??0)>netEff&&(extracted!.subtotalCents??0)-netEff<=savH+100)extracted!.subtotalCents=netEff;extracted!.invoiceNumber = plausibleInvoiceNumber(extracted!.invoiceNumber,(extracted!.totalCents??0),extracted!.subtotalCents) || plausibleInvoiceNumber(rawHeader?.invoiceNumber,(extracted!.totalCents??0),extracted!.subtotalCents) || '';
      Object.assign(extracted as any, repairLiveCandidate(extracted, rawHeader, rawTexts)); extracted!.invoiceDate = extractInvoiceDate(extracted!.invoiceDate) || extractInvoiceDate(reconText) || undefined;
      if((cand as any).visionTotal>0) extracted!.totalCents=(cand as any).visionTotal; const matched = matchInvoiceLines(extracted!.lines, catalog);

      const draft = await withTransaction(async (client) => {
        const { rows: scans } = await client.query(
          `INSERT INTO invoice_scans (store_id, supplier, invoice_number, status, raw)
           VALUES ($1, $2, $3, 'draft', $4) RETURNING id`,
          [
            body.storeId,
            extracted!.supplier,
            extracted!.invoiceNumber,
            JSON.stringify(extracted),
          ],
        );
        const scanId: string = scans[0].id;
        const draftShape = createDraft({
          id: scanId,
          storeId: body.storeId,
          supplier: extracted.supplier,
          invoiceNumber: extracted.invoiceNumber,
          invoiceDate: extracted.invoiceDate,
          subtotalCents: extracted.subtotalCents,
          taxCents: extracted!.taxCents,
          surchargeCents: extracted.surchargeCents,
          totalCents: resolveTotalCents(extracted.totalCents, extracted.expectedTotalCents, extracted),
          lines: matched,
        });
        for (const line of matched) {
          await client.query(
            `INSERT INTO invoice_lines
               (invoice_scan_id, product_id, name, barcode, qty, unit_cost_cents, discount_cents, status, confirmed)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE)`,
            [
              scanId,
              line.productId,
              line.name,
              line.barcode ?? null,
              line.qty,
              line.unitCostCents,
              (line as any).discountCents ?? 0, line.status,
            ],
          );
        }
        return draftShape;
      }, pool);

      // Return the persisted draft with real DB line ids, not the temp ones.
      const { rows: lines } = await pool.query(
        `SELECT id, product_id, name, barcode, qty, unit_cost_cents, discount_cents, status, confirmed
           FROM invoice_lines WHERE invoice_scan_id = $1 ORDER BY created_at`,
        [draft.id],
      );
      res.status(201).json({
        ...draft,
      savingsCents: extracted.savingsCents ?? null,
        lines,
        warnings: [
          ...(await draftWarnings(pool, draft, matched, catalog)),
          ...(beverageRows(reconText.split(/\r?\n/)) || /whole foods market/i.test(reconText)
            ? ['Partial scan possible. Check every product, UPC, case versus unit quantity and price against the paper. Unreadable rows may be missing.']
            : []),
        ],
        // Which reader won, and the exact text it read — the UI shows this
        // (not the phone's own OCR text) in "What was read from the photo".
        reader, debug:{build:(process.env.RENDER_GIT_COMMIT??'local').slice(0,7),path:'/invoices/scan',reader, finalize: true,candidates:cand,candidateTotals:(extracted as any).candidateTotals??[],grandTotalCents:(extracted as any).grandTotalCents,selectedTotalCents:extracted.totalCents,rawHeader}, readerLog: reader + ' reader selected',
        rawText: reconText,
        rows,
        reconciliation: reconOverride
          ? {
              expectedTotalCents: reconOverride.expectedTotalCents,
              linesTotalCents: matched.reduce((s, l) => s + l.qty * l.unitCostCents, 0),
              expectedUnits: reconOverride.expectedUnits,
              linesUnits: matched.reduce((s, l) => s + l.qty, 0),
              matches:
                (reconOverride.expectedTotalCents === null ||
                  Math.abs(
                    matched.reduce((s, l) => s + l.qty * l.unitCostCents, 0) -
                      reconOverride.expectedTotalCents,
                  ) <= 200) &&
                (reconOverride.expectedUnits === null ||
                  matched.reduce((s, l) => s + l.qty, 0) === reconOverride.expectedUnits),
            }
          : reconcileInvoice(reconText, matched),
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: 'Invalid scan request', details: err.issues });
        return;
      }
      if (err instanceof Error) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

const textSchema = z.object({
  storeId: z.string().uuid(),
  text: z.string().min(20).max(20000),
});

/**
 * POST /api/invoices/text — create a draft from invoice text the user
 * pasted (e.g. copied from the photo with iPhone Live Text, which reads
 * this kind of invoice far better than the in-app OCR). Same parser and
 * same draft-only flow as a photo scan.
 */
router.post('/text', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = textSchema.parse(req.body);
    const store = await pool.query(`SELECT id FROM stores WHERE id = $1`, [body.storeId]);
    if (store.rows.length === 0) {
      res.status(404).json({ error: 'Store not found' });
      return;
    }
    let extracted: Awaited<ReturnType<TextOcrProvider['extract']>>;
    try {
      extracted = await new TextOcrProvider().extract(body.text);
    } catch (e) {
      res.status(422).json({
        error: e instanceof Error ? e.message : 'Could not read any invoice lines from that text.',
      });
      return;
    }
    const { rows: catalog } = await pool.query(
      `SELECT id, name, barcode, cost_cents FROM products WHERE company_id = $1::uuid`,
        [req.user?.companyId],
    );
    finalizeLiveInvoice(extracted, null); extracted.lines = cleanInvoiceLines(extracted.lines, { invoiceTotalCents: extracted.totalCents });
    extracted.invoiceNumber = plausibleInvoiceNumber(extracted.invoiceNumber) || '';
    extracted.invoiceDate = extractInvoiceDate(extracted.invoiceDate) || extractInvoiceDate(body.text) || undefined;
    const matched = matchInvoiceLines(extracted.lines, catalog);
    const draft = await withTransaction(async (client) => {
      const { rows: scans } = await client.query(
        `INSERT INTO invoice_scans (store_id, supplier, invoice_number, status, raw)
         VALUES ($1, $2, $3, 'draft', $4) RETURNING id`,
        [
          body.storeId,
          extracted.supplier,
          extracted.invoiceNumber,
          JSON.stringify({ ...extracted, source: 'pasted-text' }),
        ],
      );
      const scanId: string = scans[0].id;
      const draftShape = createDraft({
        id: scanId,
        storeId: body.storeId,
        supplier: extracted.supplier,
        invoiceNumber: extracted.invoiceNumber,
        invoiceDate: extracted.invoiceDate,
        subtotalCents: extracted.subtotalCents,
        taxCents: extracted!.taxCents,
        surchargeCents: extracted.surchargeCents,
        totalCents: resolveTotalCents(extracted.totalCents, extracted.expectedTotalCents, extracted),
        lines: matched,
      });
      for (const line of matched) {
        await client.query(
          `INSERT INTO invoice_lines
             (invoice_scan_id, product_id, name, barcode, qty, unit_cost_cents, discount_cents, status, confirmed)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE)`,
          [
            scanId,
            line.productId,
            line.name,
            line.barcode ?? null,
            line.qty,
            line.unitCostCents,
            (line as any).discountCents ?? 0, line.status,
          ],
        );
      }
      return draftShape;
    }, pool);
    const { rows: lines } = await pool.query(
      `SELECT id, product_id, name, barcode, qty, unit_cost_cents, discount_cents, status, confirmed
         FROM invoice_lines WHERE invoice_scan_id = $1 ORDER BY created_at`,
      [draft.id],
    );
    res.status(201).json({
      ...draft,
      savingsCents: extracted.savingsCents ?? null,
      lines,
      warnings: await draftWarnings(pool, draft, matched, catalog),
      debug: { build: process.env.RENDER_GIT_COMMIT?.slice(0, 7) || process.env.GIT_COMMIT?.slice(0, 7) || 'dev', path: '/api/invoices/text', reader: 'text', finalize: true },
      reconciliation: reconcileInvoice(body.text, matched),
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid pasted-text request', details: err.issues });
      return;
    }
    next(err);
  }
});

const updateLineSchema = z.object({
  qty: z.number().int().min(1).optional(),
  unitCostCents: z.number().int().min(0).optional(),
});

/**
 * PATCH /api/invoices/:id/lines/:lineId — correct a draft line's qty/cost
 * before confirming. The UI lets the user edit qty/cost in the draft
 * table; without this endpoint those edits were silently ignored and the
 * original OCR values were posted. Only unconfirmed lines of a draft can
 * be edited.
 */
router.patch('/:id/lines/:lineId', requireRowStore(pool, 'invoice_scans', { param: 'id' }), async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!isUuid(req.params.id) || !isUuid(req.params.lineId)) {
      res.status(404).json({ error: 'Invoice line not found' });
      return;
    }
    const body = updateLineSchema.parse(req.body);
    if (body.qty === undefined && body.unitCostCents === undefined) {
      res.status(400).json({ error: 'Nothing to update' });
      return;
    }
    const result = await withTransaction(async (client) => {
      const { rows: scans } = await client.query(
        `SELECT id, status FROM invoice_scans WHERE id = $1::uuid FOR UPDATE`,
        [req.params.id],
      );
      if (scans.length === 0) return { status: 404 as const, body: { error: 'Invoice not found' } };
      if (scans[0].status !== 'draft') {
        return { status: 400 as const, body: { error: `Invoice is ${scans[0].status}, not a draft` } };
      }
      const sets: string[] = [];
      const params: unknown[] = [];
      if (body.qty !== undefined) {
        params.push(body.qty);
        sets.push(`qty = $${params.length}`);
      }
      if (body.unitCostCents !== undefined) {
        params.push(body.unitCostCents);
        sets.push(`unit_cost_cents = $${params.length}`);
      }
      params.push(req.params.id, req.params.lineId);
      const { rows } = await client.query(
        `UPDATE invoice_lines SET ${sets.join(', ')}
          WHERE invoice_scan_id = $${params.length - 1}::uuid
            AND id = $${params.length}::uuid
            AND confirmed = FALSE
          RETURNING id, product_id, name, barcode, qty, unit_cost_cents, discount_cents, status, confirmed`,
        params,
      );
      if (rows.length === 0) {
        return { status: 404 as const, body: { error: 'Invoice line not found or already confirmed' } };
      }
      return { status: 200 as const, body: rows[0] };
    }, pool);
    res.status(result.status).json(result.body);
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid line update', details: err.issues });
      return;
    }
    next(err);
  }
});

  /**
   * POST /api/invoices/:id/confirm — confirm lines; only confirmed + matched
   * lines post 'receive' movements. Unmatched lines cannot be confirmed;
   * confirming zero lines is rejected (400).
   */
  router.delete('/:id', requireRowStore(pool, 'invoice_scans', { param: 'id' }), async (req: Request, res: Response, next: NextFunction) => {
try {
if (!isUuid(req.params.id)) { res.status(404).json({ error: 'Invoice draft not found' }); return; }
const { rows } = await pool.query('SELECT status FROM invoice_scans WHERE id = $1::uuid', [req.params.id]);
if (rows.length === 0) { res.status(404).json({ error: 'Invoice draft not found' }); return; }
if (rows[0].status !== 'draft') { res.status(409).json({ error: `Invoice is ${rows[0].status}, not a draft - it cannot be discarded` }); return; }
await pool.query("DELETE FROM invoice_scans WHERE id = $1::uuid AND status = 'draft'", [req.params.id]);
res.json({ ok: true, discarded: true });
} catch (err) { next(err); }
});

router.post('/:id/confirm', requireRowStore(pool, 'invoice_scans', { param: 'id' }), async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: 'Invoice not found' });
        return;
      }
      const body = confirmSchema.parse(req.body);

      const result = await withTransaction(async (client) => {
        const { rows: scans } = await client.query(
          `SELECT id, store_id, supplier, invoice_number, status
             FROM invoice_scans WHERE id = $1 FOR UPDATE`,
          [req.params.id],
        );
        if (scans.length === 0) {
          return { status: 404 as const, body: { error: 'Invoice not found' } };
        }
        const scan = scans[0];
        const { rows: lineRows } = await client.query(
          `SELECT id, product_id, name, barcode, qty, unit_cost_cents, discount_cents, status, confirmed
             FROM invoice_lines WHERE invoice_scan_id = $1 ORDER BY created_at`,
          [req.params.id],
        );

        // Recheck old drafts too, including those created by the former fuzzy matcher.
        const { rows: catalog } = await client.query(
          'SELECT id, name, barcode, cost_cents FROM products WHERE company_id = $1::uuid',
          [req.user?.companyId],
        );
        const selected = lineRows.filter((line) => body.lineIds.includes(line.id));
        const matches = matchInvoiceLines(selected.map((line) => ({
          name: line.name, barcode: line.barcode ?? undefined,
          qty: line.qty, unitCostCents: line.unit_cost_cents,
        })), catalog);
        if (matches.some((m, i) => !m.productId || m.productId !== selected[i].product_id)) {
          throw new Error('Invoice product no longer matches the catalog. Check the barcode and create a new draft.');
        }

        const draft: InvoiceDraft = {
          id: scan.id,
          storeId: scan.store_id,
          supplier: scan.supplier ?? '',
          invoiceNumber: scan.invoice_number ?? '',
          status: scan.status,
          lines: lineRows.map((r) => ({
            id: r.id,
            name: r.name,
            barcode: r.barcode ?? undefined,
            qty: r.qty,
            unitCostCents: r.unit_cost_cents, discountCents: r.discount_cents ?? 0,
            status: r.status,
            productId: r.product_id,
            matchReason: r.status === 'matched' ? 'matched in catalog' : 'No catalog match',
            confirmed: r.confirmed,
          })),
        };

        const { draft: updated, movements } = confirmLines(draft, body.lineIds);

        for (const m of movements) {
          await client.query(
            `INSERT INTO movements (store_id, product_id, type, qty_delta, cost_cents, note)
             VALUES ($1, $2, 'receive', $3, $4, $5)`,
            [m.storeId, m.productId, m.qty, m.costCents, m.note],
          );
        }
        for (const lineId of body.lineIds) {
          await client.query(
            `UPDATE invoice_lines SET confirmed = TRUE WHERE id = $1`,
            [lineId],
          );
        }
        await client.query(
          `UPDATE invoice_scans SET status = $1, updated_at = now() WHERE id = $2`,
          [updated.status, scan.id],
        );

        return {
          status: 200 as const,
          body: {
            invoiceId: scan.id,
            status: updated.status,
            confirmedLineIds: body.lineIds,
            movementsPosted: movements.length,
            movements,
          },
        };
      }, pool);

      res.status(result.status).json(result.body);
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: 'Invalid confirm request', details: err.issues });
        return;
      }
      if (err instanceof Error) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  return router;
}
