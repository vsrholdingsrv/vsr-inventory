import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { isPgForeignKeyViolation } from '../db';

/**
 * billing.ts — subscription records (v0.2.0).
 *
 * Honest scaffolding, not a payment flow: a subscription records the
 * plan a store agreed to and its monthly price. No card is charged here
 * and no checkout URL is faked — the Stripe checkout that collects
 * payment is a separate step that needs the owner's Stripe account, and
 * until it exists the record is the agreement, with payment collected
 * outside the app. Any UI built on this must say so.
 */

export const PLANS = {
  core: { name: 'Core', priceRange: '$49–$79 / store / month' },
  pro: { name: 'Pro', priceRange: '$99–$149 / store / month' },
} as const;

const subscribeSchema = z.object({
  storeId: z.string().uuid(),
  plan: z.enum(['core', 'pro']),
  priceCents: z.number().int().positive(),
});

export function billingRouter(pool: Pool): Router {
  const router = Router();

  // GET /api/billing — the published plans (ranges are the hypothesis
  // from the plan doc; the agreed price is set per store at subscribe).
  router.get('/plans', (_req: Request, res: Response) => {
    res.json([
      {
        plan: 'core',
        name: 'Core',
        priceRangeCents: [4900, 7900],
        priceRange: PLANS.core.priceRange,
        features: [
          'Ledger inventory + live stock',
          'Invoice scan (photo in, exact lines out)',
          'Price book + promotions',
          'Daily close',
        ],
      },
      {
        plan: 'pro',
        name: 'Pro',
        priceRangeCents: [9900, 14900],
        priceRange: PLANS.pro.priceRange,
        features: [
          'Everything in Core',
          'Fuel + lottery',
          'Ordering (suppliers + purchase orders)',
          'Multi-store',
        ],
      },
    ]);
  });

  // GET /api/billing/:storeId — the store's current subscription, if any.
  router.get('/:storeId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { rows } = await pool.query(
        `SELECT sub.* FROM subscriptions sub
           JOIN stores s ON s.id = sub.store_id
          WHERE sub.store_id = $1::uuid AND s.company_id = $2::uuid
          ORDER BY sub.created_at DESC LIMIT 1`,
        [req.params.storeId, req.user?.companyId],
      );
      res.json(rows[0] ?? null);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/billing/subscribe — record a store's plan + agreed price.
  // Upserts: a store has one subscription row per plan; re-subscribing
  // reactivates it at the new price.
  router.post('/subscribe', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = subscribeSchema.parse(req.body);
      const { rows: storeRows } = await pool.query(
        `SELECT id FROM stores WHERE id = $1::uuid AND company_id = $2::uuid`,
        [body.storeId, req.user?.companyId],
      );
      if (storeRows.length === 0) {
        res.status(404).json({ error: 'Store not found' });
        return;
      }
      const { rows } = await pool.query(
        `INSERT INTO subscriptions (store_id, plan, price_cents, status)
         VALUES ($1, $2, $3, 'active')
         ON CONFLICT (store_id, plan) DO UPDATE
           SET price_cents = EXCLUDED.price_cents, status = 'active', started_at = now()
         RETURNING *`,
        [body.storeId, body.plan, body.priceCents],
      );
      res.status(201).json({
        ...rows[0],
        payment: 'not_collected',
        paymentNote:
          'No card was charged. Stripe checkout is not connected yet — collect the first payment outside the app until it is.',
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: 'Invalid subscription', details: err.issues });
        return;
      }
      if (isPgForeignKeyViolation(err)) {
        res.status(404).json({ error: 'Store not found' });
        return;
      }
      next(err);
    }
  });

  return router;
}
