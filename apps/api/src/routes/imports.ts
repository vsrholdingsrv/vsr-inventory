import { createHash } from 'node:crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import {
  parseSalesCsv,
  type ColumnMapping,
  type SalesCsvRow,
} from '../csvImport';
import { logAudit, requireManagerOrOwner } from '../auth';
import { isPgUniqueViolation } from '../db';

/**
 * /api/imports/sales — CSV sales-report imports (v0.5.0).
 *
 * Bridge until live Commander sync. Owner/manager only. Two steps,
 * same as invoice drafts: preview (nothing posts) then confirm.
 * Confirm applies the live-ingest rules: unknown UPCs and lines over
 * on-hand are blocked and recorded, stock never goes negative, and
 * re-importing the identical file for the same store is refused by
 * file hash. Imported revenue lands in pos_transactions with source
 * 'csv-import' — never dressed up as live Commander data.
 */

const mappingSchema = z
  .object({
    barcode: z.string().nullable().optional(),
    qty: z.string().nullable().optional(),
    unitPrice: z.string().nullable().optional(),
    lineTotal: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
  })
  .optional();

const previewSchema = z.object({
  storeId: z.string().uuid(),
  csvText: z.string().min(1).max(2_000_000),
  mapping: mappingSchema,
});

const confirmSchema = previewSchema.extend({
  filename: z.string().min(1).max(200),
});

interface ClassifiedLine {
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

function fileHash(csvText: string): string {
  return createHash('sha256').update(csvText).digest('hex');
}

/** Aggregate rows by barcode (a report may repeat an item). */
function aggregate(rows: SalesCsvRow[]): SalesCsvRow[] {
  const byBarcode = new Map<string, SalesCsvRow>();
  const invalid: SalesCsvRow[] = [];
  for (const row of rows) {
    if (row.error) {
      invalid.push(row);
      continue;
    }
    const existing = byBarcode.get(row.barcode);
    if (!existing) {
      byBarcode.set(row.barcode, { ...row });
    } else {
      existing.qty += row.qty;
      existing.lineTotalCents =
        existing.lineTotalCents !== null && row.lineTotalCents !== null
          ? existing.lineTotalCents + row.lineTotalCents
          : null;
      if (!existing.name && row.name) existing.name = row.name;
    }
  }
  for (const row of byBarcode.values()) {
    if (row.lineTotalCents !== null && row.qty > 0) {
      row.unitPriceCents = Math.round(row.lineTotalCents / row.qty);
    }
  }
  return [...byBarcode.values(), ...invalid];
}

async function classify(
  pool: Pool,
  storeId: string,
  rows: SalesCsvRow[],
): Promise<{
  lines: ClassifiedLine[];
  catalogCost: Map<string, number>;
  shelfPrice: Map<string, number>;
}> {
  const [{ rows: catalog }, { rows: stock }, { rows: prices }] =
    await Promise.all([
      pool.query(
        `SELECT id, name, barcode, cost_cents, price_cents FROM products`,
      ),
      pool.query(
        `SELECT product_id, on_hand FROM store_inventory WHERE store_id = $1::uuid`,
        [storeId],
      ),
      pool.query(
        `SELECT product_id, price_cents FROM product_stores WHERE store_id = $1::uuid`,
        [storeId],
      ),
    ]);
  const byBarcode = new Map(catalog.map((p) => [p.barcode as string, p]));
  const onHand = new Map(
    stock.map((s) => [s.product_id as string, s.on_hand as number]),
  );
  const catalogCost = new Map(
    catalog.map((p) => [p.id as string, p.cost_cents as number]),
  );
  const shelfPrice = new Map<string, number>(
    catalog.map((p) => [p.id as string, p.price_cents as number]),
  );
  for (const p of prices)
    shelfPrice.set(p.product_id as string, p.price_cents as number);

  const remaining = new Map(onHand);
  const lines: ClassifiedLine[] = aggregate(rows).map((row) => {
    const base: ClassifiedLine = {
      barcode: row.barcode,
      name: row.name,
      qty: row.qty,
      unitPriceCents: row.unitPriceCents,
      lineTotalCents: row.lineTotalCents,
      productId: null,
      productName: null,
      onHand: null,
      status: 'invalid',
      detail: row.error,
    };
    if (row.error) return base;
    const product = byBarcode.get(row.barcode);
    if (!product) {
      return {
        ...base,
        status: 'unmatched' as const,
        detail: 'UPC is not in the catalog',
      };
    }
    const available = remaining.get(product.id as string) ?? 0;
    base.productId = product.id as string;
    base.productName = product.name as string;
    base.onHand = onHand.get(product.id as string) ?? 0;
    if (row.qty > available) {
      return {
        ...base,
        status: 'insufficient_stock' as const,
        detail: `Only ${available} on hand, file says ${row.qty} sold — line blocked, stock never goes negative`,
      };
    }
    remaining.set(product.id as string, available - row.qty);
    return { ...base, status: 'posted' as const, detail: null };
  });
  return { lines, catalogCost, shelfPrice };
}

function summarize(lines: ClassifiedLine[], shelfPrice: Map<string, number>) {
  const posted = lines.filter((l) => l.status === 'posted');
  // Revenue: file totals when present (all readable rows — the sales
  // happened even if a line is blocked for stock), else shelf-price
  // estimate on posted lines, flagged as estimated.
  const readable = lines.filter((l) => l.status !== 'invalid');
  const fileTotal = readable.reduce((s, l) => s + (l.lineTotalCents ?? 0), 0);
  const hasFileTotals = readable.some((l) => l.lineTotalCents !== null);
  const estimatedTotal = posted.reduce(
    (s, l) => s + l.qty * (shelfPrice.get(l.productId ?? '') ?? 0),
    0,
  );
  return {
    rowCount: lines.length,
    postedCount: posted.length,
    blockedCount: lines.length - posted.length,
    totalUnits: posted.reduce((s, l) => s + l.qty, 0),
    totalCents: hasFileTotals ? fileTotal : estimatedTotal,
    revenueEstimated: !hasFileTotals,
  };
}

export function importsRouter(pool: Pool): Router {
  const router = Router();
  router.use(requireManagerOrOwner);

  async function duplicateOf(storeId: string, csvText: string) {
    const { rows } = await pool.query(
      `SELECT id, filename, created_at FROM sales_imports
        WHERE store_id = $1::uuid AND file_hash = $2 AND status = 'confirmed'
        LIMIT 1`,
      [storeId, fileHash(csvText)],
    );
    return rows[0] ?? null;
  }

  /** Preview: parse + classify. Posts nothing. */
  router.post(
    '/sales/preview',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = previewSchema.safeParse(req.body);
        if (!parsed.success) {
          res
            .status(400)
            .json({ error: 'Send a store and the CSV file contents' });
          return;
        }
        const { storeId, csvText, mapping } = parsed.data;
        const result = parseSalesCsv(
          csvText,
          mapping as Partial<ColumnMapping>,
        );
        if (result.fatal) {
          res.json({
            fatal: result.fatal,
            headers: result.headers,
            mapping: result.mapping,
            lines: [],
            duplicateFile: null,
          });
          return;
        }
        const { lines, shelfPrice } = await classify(
          pool,
          storeId,
          result.rows,
        );
        const duplicate = await duplicateOf(storeId, csvText);
        res.json({
          fatal: null,
          headers: result.headers,
          mapping: result.mapping,
          lines,
          summary: summarize(lines, shelfPrice),
          duplicateFile: duplicate
            ? { filename: duplicate.filename, createdAt: duplicate.created_at }
            : null,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  /** Confirm: post the import. Same file twice for a store is refused. */
  router.post(
    '/sales',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = confirmSchema.safeParse(req.body);
        if (!parsed.success) {
          res
            .status(400)
            .json({
              error: 'Send a store, filename and the CSV file contents',
            });
          return;
        }
        const { storeId, filename, csvText, mapping } = parsed.data;
        const result = parseSalesCsv(
          csvText,
          mapping as Partial<ColumnMapping>,
        );
        if (result.fatal) {
          res.status(400).json({ error: result.fatal });
          return;
        }
        const duplicate = await duplicateOf(storeId, csvText);
        if (duplicate) {
          res.status(409).json({
            error: `This exact file was already imported for this store (${duplicate.filename}, ${new Date(duplicate.created_at).toLocaleDateString('en-US')}). Importing it again would double-deduct stock.`,
          });
          return;
        }
        const { lines, catalogCost, shelfPrice } = await classify(
          pool,
          storeId,
          result.rows,
        );
        const summary = summarize(lines, shelfPrice);
        if (summary.postedCount === 0) {
          res.status(400).json({
            error:
              'Nothing in this file can post — every line is unmatched, invalid, or over on-hand stock. Fix the catalog/stock first, then import.',
            lines,
            summary,
          });
          return;
        }

        // Transaction on the injected pool (not the module pool) so the
        // whole confirm path is testable with a fake pool.
        const client = await pool.connect();
        let importId: string;
        try {
          await client.query('BEGIN');
          importId = await (async () => {
            const { rows: imports } = await client.query(
              `INSERT INTO sales_imports
             (store_id, filename, file_hash, row_count, posted_count,
              blocked_count, total_units, total_cents, revenue_estimated, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING id`,
              [
                storeId,
                filename,
                fileHash(csvText),
                summary.rowCount,
                summary.postedCount,
                summary.blockedCount,
                summary.totalUnits,
                summary.totalCents,
                summary.revenueEstimated,
                req.user?.id ?? null,
              ],
            );
            const id = imports[0].id as string;

            // Revenue row so reports/daily close see the imported sales,
            // labeled by source. Transaction id is the import id: a replay
            // can never double-post.
            await client.query(
              `INSERT INTO pos_transactions
             (transaction_id, store_id, total_cents, source)
           VALUES ($1, $2, $3, 'csv-import')
           ON CONFLICT (transaction_id) DO NOTHING`,
              [`csv:${id}`, storeId, summary.totalCents],
            );

            for (const line of [...lines].sort((a, b) =>
              (a.productId ?? '').localeCompare(b.productId ?? ''),
            )) {
              await client.query(
                `INSERT INTO sales_import_lines
               (import_id, product_id, barcode, name, qty,
                unit_price_cents, line_total_cents, status, detail)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
                [
                  id,
                  line.productId,
                  line.barcode || null,
                  line.name || line.productName,
                  line.qty,
                  line.unitPriceCents,
                  line.lineTotalCents,
                  line.status,
                  line.detail,
                ],
              );
              if (line.status === 'posted' && line.productId) {
                await client.query(
                  `INSERT INTO movements (store_id, product_id, type, qty_delta, cost_cents, note, revenue_cents, source)
               VALUES ($1, $2, 'sale', $3, $4, $5, $6, 'csv-summary')`,
                  [
                    storeId,
                    line.productId,
                    -line.qty,
                    catalogCost.get(line.productId) ?? null,
                    `CSV import ${filename}`,
                    line.lineTotalCents ??
                      line.qty *
                        (line.unitPriceCents ??
                          shelfPrice.get(line.productId) ??
                          0),
                  ],
                );
              } else if (
                line.status === 'unmatched' ||
                line.status === 'insufficient_stock'
              ) {
                await client.query(
                  `INSERT INTO pos_events (transaction_id, store_id, product_id, upc, event_type, detail)
               VALUES ($1, $2, $3, $4, $5, $6)`,
                  [
                    `csv:${id}`,
                    storeId,
                    line.productId,
                    line.barcode,
                    line.status,
                    JSON.stringify({
                      detail: line.detail,
                      qty: line.qty,
                      filename,
                    }),
                  ],
                );
              }
            }
            return id;
          })();
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }

        await logAudit(pool, {
          user: req.user,
          action: 'sales_import.confirmed',
          detail: `Imported ${filename}: ${summary.postedCount} lines posted, ${summary.blockedCount} blocked, ${summary.totalUnits} units`,
          storeId,
        });
        res.status(201).json({ id: importId, lines, summary });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          res.status(409).json({
            error: 'This exact file was already imported for this store.',
          });
          return;
        }
        next(err);
      }
    },
  );

  /** Past imports for a store (newest first). */
  router.get(
    '/sales',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const storeId =
          typeof req.query.storeId === 'string' ? req.query.storeId : null;
        const { rows } = await pool.query(
          `SELECT i.id, i.store_id, s.name AS store_name, i.filename, i.status,
                i.row_count, i.posted_count, i.blocked_count, i.total_units,
                i.total_cents, i.revenue_estimated, i.created_at
           FROM sales_imports i
           JOIN stores s ON s.id = i.store_id
          ${storeId ? 'WHERE i.store_id = $1::uuid' : ''}
          ORDER BY i.created_at DESC
          LIMIT 50`,
          storeId ? [storeId] : [],
        );
        res.json(
          rows.map((r) => ({
            id: r.id,
            storeId: r.store_id,
            storeName: r.store_name,
            filename: r.filename,
            status: r.status,
            rowCount: r.row_count,
            postedCount: r.posted_count,
            blockedCount: r.blocked_count,
            totalUnits: r.total_units,
            totalCents: r.total_cents,
            revenueEstimated: r.revenue_estimated,
            createdAt: r.created_at,
          })),
        );
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
