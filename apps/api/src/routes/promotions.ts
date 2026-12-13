import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { applyPromotions, type Promotion } from '../promotions';
import { isPgForeignKeyViolation } from '../db';
import { requireRowStore } from '../auth';

const createSchema = z.object({
  storeId: z.string().uuid(),
  productId: z.string().uuid(),
  name: z.string().min(1).max(120),
  type: z.enum(['multibuy', 'bogo', 'percent_off']),
  buyQty: z.number().int().positive().default(1),
  freeQty: z.number().int().min(0).default(0),
  payCents: z.number().int().min(0).nullable().optional(),
  pctOff: z.number().min(0.01).max(100).nullable().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
});

const quoteSchema = z.object({
  storeId: z.string().uuid(),
  lines: z
    .array(
      z.object({
        productId: z.string().uuid(),
        qty: z.number().int().positive(),
        unitPriceCents: z.number().int().min(0),
      }),
    )
    .min(1),
});

export function rowToPromotion(r: Record<string, unknown>): Promotion {
  return {
    id: String(r.id),
    store_id: String(r.store_id),
    product_id: String(r.product_id),
    name: String(r.name),
    type: r.type as Promotion['type'],
    buy_qty: Number(r.buy_qty),
    free_qty: Number(r.free_qty),
    pay_cents: r.pay_cents === null ? null : Number(r.pay_cents),
    pct_off: r.pct_off === null ? null : Number(r.pct_off),
    starts_at: r.starts_at ? String(r.starts_at) : null,
    ends_at: r.ends_at ? String(r.ends_at) : null,
    active: Boolean(r.active),
  };
}

export function promotionsRouter(pool: Pool): Router {
  const router = Router();

  // GET /api/promotions?storeId= — all promotions for a store (newest first).
  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const storeId = String(req.query.storeId ?? '');
      if (!storeId) {
        res.status(400).json({ error: 'storeId is required' });
        return;
      }
      const { rows } = await pool.query(
        `SELECT * FROM promotions WHERE store_id = $1::uuid ORDER BY created_at DESC`,
        [storeId],
      );
      res.json(rows.map(rowToPromotion));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/promotions — create a deal.
  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = createSchema.parse(req.body);
      if (body.type === 'multibuy' && body.payCents === undefined) {
        res
          .status(400)
          .json({
            error: 'multibuy needs payCents (the price for buyQty units)',
          });
        return;
      }
      if (body.type === 'bogo' && body.freeQty === 0) {
        res.status(400).json({ error: 'bogo needs freeQty > 0' });
        return;
      }
      if (body.type === 'percent_off' && body.pctOff === undefined) {
        res.status(400).json({ error: 'percent_off needs pctOff' });
        return;
      }
      const { rows } = await pool.query(
        `INSERT INTO promotions
           (store_id, product_id, name, type, buy_qty, free_qty, pay_cents, pct_off, starts_at, ends_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          body.storeId,
          body.productId,
          body.name,
          body.type,
          body.buyQty,
          body.freeQty,
          body.payCents ?? null,
          body.pctOff ?? null,
          body.startsAt ?? null,
          body.endsAt ?? null,
        ],
      );
      res.status(201).json(rowToPromotion(rows[0]));
    } catch (err) {
      if (err instanceof z.ZodError) {
        res
          .status(400)
          .json({ error: 'Invalid promotion', details: err.issues });
        return;
      }
      if (isPgForeignKeyViolation(err)) {
        res.status(404).json({ error: 'Store or product not found' });
        return;
      }
      next(err);
    }
  });

  // PATCH /api/promotions/:id — turn a deal on or off (or change its dates).
  router.patch(
    '/:id',
    requireRowStore(pool, 'promotions', { param: 'id' }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const patch = z
          .object({
            active: z.boolean().optional(),
            startsAt: z.string().nullable().optional(),
            endsAt: z.string().nullable().optional(),
          })
          .parse(req.body);
        const sets: string[] = [];
        const params: unknown[] = [];
        if (patch.active !== undefined) {
          params.push(patch.active);
          sets.push(`active = $${params.length}`);
        }
        if (patch.startsAt !== undefined) {
          params.push(patch.startsAt);
          sets.push(`starts_at = $${params.length}`);
        }
        if (patch.endsAt !== undefined) {
          params.push(patch.endsAt);
          sets.push(`ends_at = $${params.length}`);
        }
        if (sets.length === 0) {
          res.status(400).json({ error: 'Nothing to update' });
          return;
        }
        params.push(req.params.id);
        const { rows } = await pool.query(
          `UPDATE promotions SET ${sets.join(', ')} WHERE id = $${params.length}::uuid RETURNING *`,
          params,
        );
        if (rows.length === 0) {
          res.status(404).json({ error: 'Promotion not found' });
          return;
        }
        res.json(rowToPromotion(rows[0]));
      } catch (err) {
        if (err instanceof z.ZodError) {
          res
            .status(400)
            .json({ error: 'Invalid update', details: err.issues });
          return;
        }
        next(err);
      }
    },
  );

  // POST /api/promotions/quote — price lines with the store's live deals.
  // The single source of truth for what a customer pays; the POS Terminal
  // and the Commander ingest both call it (the ingest calls the engine
  // directly, same math, no HTTP round-trip).
  router.post(
    '/quote',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = quoteSchema.parse(req.body);
        const { rows } = await pool.query(
          `SELECT * FROM promotions WHERE store_id = $1::uuid AND active = TRUE`,
          [body.storeId],
        );
        const priced = applyPromotions(
          body.lines.map((l) => ({
            product_id: l.productId,
            qty: l.qty,
            unitPriceCents: l.unitPriceCents,
          })),
          rows.map(rowToPromotion),
        );
        res.json({
          lines: priced,
          totalCents: priced.reduce((s, l) => s + l.totalCents, 0),
          discountCents: priced.reduce((s, l) => s + l.discountCents, 0),
        });
      } catch (err) {
        if (err instanceof z.ZodError) {
          res
            .status(400)
            .json({ error: 'Invalid quote request', details: err.issues });
          return;
        }
        next(err);
      }
    },
  );

  return router;
}
