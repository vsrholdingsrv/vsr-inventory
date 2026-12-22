import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { isPricingMethod, priceFromCost, pricingPctError, type PricingMethod } from '../pricing';
import { isPgUniqueViolation, isUuid, resolveStoreId } from '../db';

const createStoreSchema = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  city: z.string().optional(),
  state: z.string().optional(),
  address: z.string().optional(),
  isHome: z.boolean().optional(),
  registerId: z.string().optional(),
  pricingMethod: z.enum(["markup", "gross_margin"]).optional(),
  pricingPct: z.number().min(0).max(500).optional(),
  marginPct: z.number().min(0).max(500).optional(),
  defaultMarginPct: z.number().min(0).max(500).optional(),
});

const rolloutSchema = z.object({
  /** Explicit per-product margins. */
  margins: z
    .array(z.object({ productId: z.string().uuid(), marginPct: z.number().min(0).max(500) }))
    .optional(),
  /** Fallback margin applied to every product carried by the store. */
  defaultMarginPct: z.number().min(0).max(500).optional(),
  pricingMethod: z.enum(["markup", "gross_margin"]).optional(),
});

export function storesRouter(pool: Pool): Router {
  const router = Router();

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      // margin_pct is the store's most common per-product margin (from
      // product_stores); NULL when the store carries nothing yet.
      // An employee only ever sees their own store (v0.3.0 roles).
      const employeeStoreId =
        req.user && req.user.role !== 'owner' ? req.user.storeId : null;
      const { rows } = await pool.query(
        `SELECT s.id, s.code, s.name, s.city, s.state, s.address, s.is_home,
                s.register_id, s.created_at, s.pricing_method, s.pricing_pct,
                COALESCE((SELECT mode() WITHIN GROUP (ORDER BY ps.margin_pct)
                   FROM product_stores ps WHERE ps.store_id = s.id), s.pricing_pct) AS margin_pct
           FROM stores s
          WHERE s.company_id = $2::uuid
            AND ($1::uuid IS NULL OR s.id = $1::uuid)
          ORDER BY s.code`,
        [employeeStoreId, req.user?.companyId],
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const storeId = await resolveStoreId(pool, req.params.id, req.user?.companyId);
      if (!storeId) {
        res.status(404).json({ error: 'Store not found' });
        return;
      }
      if (req.user && req.user.role !== 'owner' && req.user.storeId !== storeId) {
        res.status(403).json({ error: 'You can only work in your own store' });
        return;
      }
      const { rows } = await pool.query(
        `SELECT id, code, name, city, state, address, is_home, register_id, created_at
           FROM stores WHERE id = $1::uuid`,
        [storeId],
      );
      if (rows.length === 0) {
        res.status(404).json({ error: 'Store not found' });
        return;
      }
      res.json(rows[0]);
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = createStoreSchema.parse(req.body);
    const pricingMethod = body.pricingMethod ?? "markup";
    const pricingPct = body.pricingPct ?? body.marginPct ?? body.defaultMarginPct ?? 30;
    const pctErr = pricingPctError(pricingPct, pricingMethod);
    if (pctErr) { res.status(400).json({ error: pctErr }); return; }
      const { rows } = await pool.query(
        `INSERT INTO stores (code, name, city, state, address, is_home, register_id, company_id, pricing_method, pricing_pct)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [
          body.code,
          body.name,
          body.city ?? null,
          body.state ?? null,
          body.address ?? null,
          body.isHome ?? false,
          body.registerId ?? null,
          req.user?.companyId,
        pricingMethod,
        pricingPct,
        ],
      );
      res.status(201).json(rows[0]);
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: 'Invalid store', details: err.issues });
        return;
      }
      if (isPgUniqueViolation(err)) {
        res.status(409).json({ error: `Store code ${req.body?.code} already exists` });
        return;
      }
      next(err);
    }
  });

  /**
   * PATCH /api/stores/:id — rename / update a store's details (name, city,
   * state, address, is_home). Per-product margins are NOT set here; use
   * POST /api/stores/:id/rollout for margin repricing.
   */
  router.patch('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const patchSchema = z.object({
        name: z.string().min(1).optional(),
        city: z.string().optional(),
        state: z.string().optional(),
        address: z.string().optional(),
        isHome: z.boolean().optional(),
      pricingMethod: z.enum(["markup", "gross_margin"]).optional(),
      pricingPct: z.number().min(0).max(500).optional(),
      });
      const body = patchSchema.parse(req.body);
      const sets: string[] = [];
      const params: unknown[] = [];
      const map: Record<string, string> = {
        name: 'name',
        city: 'city',
        state: 'state',
        address: 'address',
        isHome: 'is_home',
      pricingMethod: 'pricing_method',
      pricingPct: 'pricing_pct',
      };
      for (const [key, col] of Object.entries(map)) {
        if (body[key as keyof typeof body] !== undefined) {
          params.push(body[key as keyof typeof body]);
          sets.push(`${col} = $${params.length}`);
        }
      }
      if (sets.length === 0) {
        res.status(400).json({ error: 'Nothing to update' });
        return;
      }
      const storeId = await resolveStoreId(pool, req.params.id, req.user?.companyId);
      if (!storeId) {
        res.status(404).json({ error: 'Store not found' });
        return;
      }
      params.push(storeId);
      const { rows } = await pool.query(
        `UPDATE stores SET ${sets.join(', ')} WHERE id = $${params.length}::uuid RETURNING *`,
        params,
      );
      if (rows.length === 0) {
        res.status(404).json({ error: 'Store not found' });
        return;
      }
      res.json(rows[0]);
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: 'Invalid store update', details: err.issues });
        return;
      }
      next(err);
    }
  });

  /**
   * POST /api/stores/:id/rollout — set per-store margins and reprice from cost.
   * For each product: price_cents = priceFromCost(cost_cents, marginPct).
   * Upserts product_stores; existing on-hand is untouched (pricing is not stock).
   */
  router.post('/:id/rollout', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = rolloutSchema.parse(req.body);
      if (!body.margins && body.defaultMarginPct === undefined) {
        res.status(400).json({ error: 'Provide margins[] and/or defaultMarginPct' });
        return;
      }

      const storeId = await resolveStoreId(pool, req.params.id, req.user?.companyId);
      if (!storeId) {
        res.status(404).json({ error: 'Store not found' });
        return;
      }

      const storeRow = await pool.query("SELECT pricing_method FROM stores WHERE id = $1", [storeId]);
      const pricingMethod: PricingMethod = body.pricingMethod ?? (isPricingMethod(storeRow.rows[0]?.pricing_method) ? storeRow.rows[0].pricing_method : "markup");
      const pcts = [body.defaultMarginPct, ...(body.margins ?? []).map((m) => m.marginPct)].filter((v): v is number => v !== undefined);
      const pctErr = pcts.map((v) => pricingPctError(v, pricingMethod)).find(Boolean);
      if (pctErr) { res.status(400).json({ error: pctErr }); return; }
      await pool.query("UPDATE stores SET pricing_method = $2, pricing_pct = COALESCE($3, pricing_pct) WHERE id = $1", [storeId, pricingMethod, body.defaultMarginPct ?? null]);

      const explicit = new Map(
        (body.margins ?? []).map((m) => [m.productId, m.marginPct]),
      );

      // Only reprice products this store already carries. Repricing every
      // product in the catalog would silently stock uncarried products at
      // the store (new product_stores rows) and inflate the dashboard's
      // stocked-product / low-stock counts.
      const { rows: products } = await pool.query(
        `SELECT p.id, p.cost_cents, p.price_cents
           FROM products p
           JOIN product_stores ps
             ON ps.product_id = p.id AND ps.store_id = $1::uuid`,
        [storeId],
      );

      const updated: Array<{ productId: string; marginPct: number; priceCents: number }> = [];
      for (const product of products) {
        const marginPct = explicit.get(product.id) ?? body.defaultMarginPct;
        if (marginPct === undefined) continue;
        const priceCents = priceFromCost(product.cost_cents, marginPct, pricingMethod);
        await pool.query(
          `INSERT INTO product_stores (store_id, product_id, margin_pct, price_cents)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (store_id, product_id)
           DO UPDATE SET margin_pct = EXCLUDED.margin_pct,
                         price_cents = EXCLUDED.price_cents,
                         updated_at = now()`,
          [storeId, product.id, marginPct, priceCents],
        );
        updated.push({ productId: product.id, marginPct, priceCents });
      }

      res.json({ storeId, pricingMethod, pricingPct: body.defaultMarginPct ?? null, updatedCount: updated.length, updated });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: 'Invalid rollout', details: err.issues });
        return;
      }
      next(err);
    }
  });

  return router;
}
