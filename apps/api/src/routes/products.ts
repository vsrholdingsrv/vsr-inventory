import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import {
  isPgUniqueViolation,
  isUuid,
  resolveStoreId,
  withTransaction,
} from '../db';
import { isPricingMethod, priceFromCost, pricingPctError } from '../pricing';

const createProductSchema = z.object({
  barcode: z.string().min(1),
  name: z.string().min(1),
  category: z.string().optional(),
  costCents: z.number().int().min(0),
  priceCents: z.number().int().min(0).optional(),
  /** Margin % — when given, price is computed from cost + margin. */
  marginPct: z.number().min(0).max(500).optional(),
  /** Store to stock it at (id or code); defaults to the home store. */
  storeId: z.string().optional(),
  /** Par level at that store; defaults to 0 (no par yet). */
  parQty: z.number().int().min(0).optional(),
});

export function productsRouter(pool: Pool): Router {
  const router = Router();

  // GET /api/products — catalog with per-store on-hand when ?storeId= given.
  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawStoreId =
        typeof req.query.storeId === 'string' ? req.query.storeId : null;
      // A store code (STORE-001) is accepted here, not just a UUID id;
      // anything else that resolves to no store is a 404, never a 500.
      const storeId = rawStoreId ? await resolveStoreId(pool, rawStoreId, req.user?.companyId) : null;
      if (rawStoreId && !storeId) {
        res.status(404).json({ error: 'Store not found' });
        return;
      }
      if (storeId) {
        const { rows } = await pool.query(
          `SELECT product_id AS id, barcode, name, category, cost_cents,
                  price_cents, margin_pct, par_qty, on_hand
             FROM store_inventory
            WHERE store_id = $1::uuid
            ORDER BY name`,
          [storeId],
        );
        res.json(rows);
        return;
      }
      const { rows } = await pool.query(
        `SELECT id, barcode, name, category, cost_cents, price_cents
             FROM products WHERE company_id = $1::uuid ORDER BY name`,
        [req.user?.companyId],
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/products/:id — one product + on-hand across all stores.
  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      // A malformed id is "not found", not a 500: Postgres rejects a
      // non-UUID string in `p.id = $1` with 22P02.
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: 'Product not found' });
        return;
      }
      const { rows } = await pool.query(
        `SELECT p.id, p.barcode, p.name, p.category, p.cost_cents, p.price_cents,
                COALESCE(SUM(oh.on_hand), 0)::INTEGER AS on_hand_total
           FROM products p
           LEFT JOIN store_product_on_hand oh ON oh.product_id = p.id
          WHERE p.id = $1::uuid AND p.company_id = $2::uuid
          GROUP BY p.id`,
        [req.params.id, req.user?.companyId],
      );
      if (rows.length === 0) {
        res.status(404).json({ error: 'Product not found' });
        return;
      }
      res.json(rows[0]);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/products — add a product to the catalog AND stock it at a
  // store. Creating the catalog row alone used to leave the product
  // invisible everywhere: Scan looks it up per-store, so a product with
  // no product_stores row could never be found or sold after adding.
  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = createProductSchema.parse(req.body);
      let priceCents =
        body.priceCents ?? priceFromCost(body.costCents, body.marginPct ?? 30);
      let marginPct =
        body.marginPct ??
        (body.costCents > 0
          ? Math.round(((priceCents - body.costCents) / body.costCents) * 100 * 100) / 100
          : 30);
      const storeId = body.storeId
        ? await resolveStoreId(pool, body.storeId, req.user?.companyId)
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
  // Every store in the company gets a product_stores row, priced from
  // that store's own pricing_pct/pricing_method. An explicit priceCents
  // applies to the selected store only; an explicit marginPct overrides
  // the percent (each store's method still applies). Par applies to
  // every store; on-hand starts at 0 (no quantity in the form).
  const { rows: companyStoreRows } = await pool.query(
    'SELECT id, pricing_method, pricing_pct FROM stores WHERE company_id = $1::uuid ORDER BY code',
    [req.user?.companyId],
  );
  const companyStores: any[] = companyStoreRows.length
    ? companyStoreRows
    : [{ id: storeId, pricing_method: 'markup', pricing_pct: marginPct }];
  if (!companyStores.some((st) => st.id === storeId)) {
    res.status(404).json({ error: 'Store not found' });
    return;
  }
  const storePricing = companyStores.map((st) => {
    const method = isPricingMethod(st.pricing_method) ? st.pricing_method : 'markup';
    const pct = body.marginPct ?? (st.pricing_pct != null ? Number(st.pricing_pct) : 30);
    const explicit = body.priceCents !== undefined && st.id === storeId;
    return { storeId: st.id as string, pct, method,
      priceCents: explicit ? body.priceCents! : priceFromCost(body.costCents, pct, method) };
  });
  for (const st of storePricing) {
    if (body.priceCents !== undefined && st.storeId === storeId) continue;
    const pctErr = pricingPctError(st.pct, st.method);
    if (pctErr) { res.status(400).json({ error: pctErr }); return; }
  }
  const selected = storePricing.find((st) => st.storeId === storeId)!;
  priceCents = selected.priceCents;
  marginPct = selected.pct;
  const created = await (async () => {
        // Two writes, kept together: if stocking fails, remove the
        // catalog row so we never leave an invisible product behind.
        // (withTransaction uses the module pool, so it can't run against
        // a caller-supplied pool — sequential + cleanup instead.)
        const { rows } = await pool.query(
          `INSERT INTO products (barcode, name, category, cost_cents, price_cents, company_id)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [body.barcode, body.name, body.category ?? null, body.costCents, priceCents, req.user?.companyId],
        );
        try {
      for (const st of storePricing) {
        await pool.query(
          `INSERT INTO product_stores (store_id, product_id, margin_pct, price_cents, par_qty)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (store_id, product_id)
           DO UPDATE SET margin_pct = EXCLUDED.margin_pct,
                         price_cents = EXCLUDED.price_cents,
                         par_qty = EXCLUDED.par_qty,
                         updated_at = now()`,
          [st.storeId, rows[0].id, st.pct, st.priceCents, body.parQty ?? 0],
        );
      }
        } catch (err) {
          await pool.query(`DELETE FROM products WHERE id = $1::uuid`, [rows[0].id]);
          throw err;
        }
        return rows[0];
      })();
      const { rows: stocked } = await pool.query(
        `SELECT product_id AS id, barcode, name, category, cost_cents,
                price_cents, margin_pct, par_qty, on_hand
           FROM store_inventory WHERE store_id = $1::uuid AND product_id = $2::uuid`,
        [storeId, created.id],
      );
      res.status(201).json(stocked[0] ?? created);
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: 'Invalid product', details: err.issues });
        return;
      }
      if (isPgUniqueViolation(err)) {
        res.status(409).json({ error: `Barcode ${req.body?.barcode} already exists` });
        return;
      }
      next(err);
    }
  });

  /**
   * POST /api/products/restock-all — one-click demo refill: for the given
   * store (or the first store), receive every product below par up to par.
   * Each refill is an append-only 'receive' movement in the ledger.
   */
  router.post('/restock-all', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requested = typeof req.body?.storeId === 'string' ? req.body.storeId : null;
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
      const { rows: below } = await pool.query(
        `SELECT product_id, on_hand, par_qty, cost_cents
           FROM store_inventory WHERE store_id = $1 AND on_hand < par_qty`,
        [storeId],
      );
      await withTransaction(async (client) => {
        for (const row of below) {
          const qty = row.par_qty - row.on_hand;
          await client.query(
            `INSERT INTO movements (store_id, product_id, type, qty_delta, cost_cents, note)
             VALUES ($1, $2, 'receive', $3, $4, 'Restock to par — one-click demo refill')`,
            [storeId, row.product_id, qty, row.cost_cents],
          );
        }
      }, pool);
      const { rows } = await pool.query(
        `SELECT product_id AS id, barcode, name, category, cost_cents,
                price_cents, margin_pct, par_qty, on_hand
           FROM store_inventory WHERE store_id = $1 ORDER BY name`,
        [storeId],
      );
      res.json({ storeId, restockedCount: below.length, products: rows });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
