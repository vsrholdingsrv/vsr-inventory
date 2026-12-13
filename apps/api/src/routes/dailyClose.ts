import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { isPgForeignKeyViolation } from '../db';

const closeSchema = z.object({
  storeId: z.string().uuid(),
  closeDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'closeDate must be YYYY-MM-DD'),
  countedCashCents: z.number().int().min(0),
  cardCents: z.number().int().min(0).default(0),
  lotteryCents: z.number().int().min(0).default(0),
  notes: z.string().max(500).nullable().optional(),
});

export function dailyCloseRouter(pool: Pool): Router {
  const router = Router();

  // GET /api/daily-closes?storeId= — closes, newest first.
  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const storeId = String(req.query.storeId ?? '');
      if (!storeId) {
        res.status(400).json({ error: 'storeId is required' });
        return;
      }
      const { rows } = await pool.query(
        `SELECT * FROM daily_closes WHERE store_id = $1::uuid ORDER BY close_date DESC LIMIT 60`,
        [storeId],
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/daily-closes — close one day. Expected sales are computed
  // from that day's POS transactions (the ledger's own record), never
  // typed in — the owner only counts the drawer and enters card +
  // lottery totals. over_short is derived by the table, not the caller.
  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = closeSchema.parse(req.body);
      const { rows: sales } = await pool.query(
        `SELECT COALESCE(SUM(total_cents), 0)::INTEGER AS expected_sales_cents,
                COALESCE(SUM(discount_cents), 0)::INTEGER AS discount_cents,
                COUNT(*)::INTEGER AS transaction_count
           FROM pos_transactions
          WHERE store_id = $1::uuid
            AND source IN ('csv','csv-import') AND DATE(COALESCE(occurred_at, created_at) AT TIME ZONE 'UTC') = $2::date`,
        [body.storeId, body.closeDate],
      );
      const expected = Number(sales[0]?.expected_sales_cents ?? 0);
      const { rows } = await pool.query(
        `INSERT INTO daily_closes
           (store_id, close_date, expected_sales_cents, counted_cash_cents, card_cents, lottery_cents, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (store_id, close_date) DO NOTHING
         RETURNING *`,
        [
          body.storeId,
          body.closeDate,
          expected,
          body.countedCashCents,
          body.cardCents,
          body.lotteryCents,
          body.notes ?? null,
        ],
      );
      if (rows.length === 0) {
        res.status(409).json({
          error: `A close already exists for ${body.closeDate} at this store`,
        });
        return;
      }
      res.status(201).json({
        ...rows[0],
        discount_cents: Number(sales[0]?.discount_cents ?? 0),
        transaction_count: Number(sales[0]?.transaction_count ?? 0),
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res
          .status(400)
          .json({ error: 'Invalid daily close', details: err.issues });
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
