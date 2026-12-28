import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { requireManagerOrOwner } from '../auth';
import { resolveStoreId } from '../db';

/**
 * GET /api/reports/profit?storeId=&from=&to= — profit & shrinkage (v0.4.0).
 *
 * Owner or manager only (employees never see money figures). A manager
 * is pinned to their own store; an owner may pick one store or all.
 * Dates are inclusive YYYY-MM-DD; default is the last 30 days.
 *
 * Honesty notes baked into the numbers:
 * - Revenue is the POS transaction total actually rung up.
 * - COGS uses the cost snapshot on each sale movement (catalog cost
 *   when a movement has none).
 * - Per-product revenue is units × current shelf price — an estimate,
 *   labeled as such in the UI, because POS lines are not stored
 *   per-product with their rung price.
 * - Turnover uses current inventory value, not a period average.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function reportsRouter(pool: Pool): Router {
  const router = Router();

  router.get(
    '/profit',
    requireManagerOrOwner,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const user = req.user!;
        const rawStoreId =
          typeof req.query.storeId === 'string' ? req.query.storeId : null;
        let storeId = rawStoreId
          ? await resolveStoreId(pool, rawStoreId, user.companyId)
          : null;
        if (rawStoreId && !storeId) {
          res.status(404).json({ error: 'Store not found' });
          return;
        }
        if (user.role === 'manager') {
          // Managers only ever report on their own store.
          storeId = user.storeId;
        }

        const toRaw = typeof req.query.to === 'string' ? req.query.to : null;
        const fromRaw =
          typeof req.query.from === 'string' ? req.query.from : null;
        if ((toRaw && !DATE_RE.test(toRaw)) || (fromRaw && !DATE_RE.test(fromRaw))) {
          res.status(400).json({ error: 'Dates must be YYYY-MM-DD' });
          return;
        }
        const to = toRaw ?? isoDate(new Date());
        const from =
          fromRaw ??
          isoDate(new Date(Date.now() - 29 * 24 * 60 * 60 * 1000));
        if (from > to) {
          res.status(400).json({ error: 'from must be on or before to' });
          return;
        }
        // Half-open range [from, to+1day) in the caller's timezone (tz query param, default UTC);
        // comparison against timestamptz — good enough for store reports.
        const tzRaw = typeof req.query.tz === 'string' ? req.query.tz : 'UTC';
  const tz = Intl.supportedValuesOf('timeZone').includes(tzRaw) ? tzRaw : 'UTC';
  const params: unknown[] = [from, to];
        // Tenancy: no store named = every store in the user's company.
        const storeClause = storeId
          ? 'AND store_id = $3::uuid'
          : 'AND store_id IN (SELECT id FROM stores WHERE company_id = $3::uuid)';
        const storeClauseM = storeId
          ? 'AND m.store_id = $3::uuid'
          : 'AND m.store_id IN (SELECT id FROM stores WHERE company_id = $3::uuid)';
        params.push(storeId ?? user.companyId);
    params.push(tz);
        const range = `(created_at AT TIME ZONE $4::text) >= $1::date AND (created_at AT TIME ZONE $4::text) < ($2::date + INTERVAL '1 day')`;
        const includeSimulated = req.query.includeSimulated === "true" || req.query.includeSimulated === "1";
    const simPos = includeSimulated ? "" : " AND source <> 'commander-simulated'";
    const simMov = includeSimulated ? "" : " AND COALESCE(m.note, '') NOT LIKE 'Simulated checkout %' AND NOT EXISTS (SELECT 1 FROM pos_transactions pt WHERE pt.source = 'commander-simulated' AND pt.store_id = m.store_id AND m.note = 'POS ' || pt.transaction_id)";
    const rangeM = `(m.created_at AT TIME ZONE $4::text) >= $1::date AND (m.created_at AT TIME ZONE $4::text) < ($2::date + INTERVAL '1 day')`;

        const [revenue, sales, losses, returns, byProduct, inventory] =
          await Promise.all([
            pool.query(
              `SELECT COALESCE(SUM(total_cents), 0)::INTEGER AS revenue_cents,
                      COUNT(*)::INTEGER AS transactions
                 FROM pos_transactions
                WHERE ${range} ${storeClause}${simPos}`,
              params,
            ),
            pool.query(
              `SELECT COALESCE(SUM(-m.qty_delta), 0)::INTEGER AS units_sold,
                      COALESCE(SUM(-m.qty_delta * COALESCE(m.cost_cents, p.cost_cents)), 0)::INTEGER AS cogs_cents
                 FROM movements m
                 JOIN products p ON p.id = m.product_id
                WHERE m.type = 'sale' AND ${rangeM} ${storeClauseM}${simMov}`,
              params,
            ),
            pool.query(
              `SELECT m.type,
                      COALESCE(SUM(-m.qty_delta), 0)::INTEGER AS units,
                      COALESCE(SUM(-m.qty_delta * COALESCE(m.cost_cents, p.cost_cents)), 0)::INTEGER AS value_cents
                 FROM movements m
                 JOIN products p ON p.id = m.product_id
                WHERE m.type IN ('shrinkage', 'waste', 'damage', 'expired', 'count-correction') AND m.qty_delta < 0
                  AND ${rangeM} ${storeClauseM}${simMov}
                GROUP BY m.type`,
              params,
            ),
            pool.query(
              `SELECT COALESCE(SUM(m.qty_delta), 0)::INTEGER AS units
                 FROM movements m
                WHERE m.type = 'return' AND ${rangeM} ${storeClauseM}${simMov}`,
              params,
            ),
            pool.query(
              `SELECT p.id AS product_id, p.name, p.barcode,
                      SUM(-m.qty_delta)::INTEGER AS units_sold,
                      SUM(-m.qty_delta * COALESCE(m.cost_cents, p.cost_cents))::INTEGER AS cogs_cents,
                      SUM(-m.qty_delta * COALESCE(ps.price_cents, p.price_cents))::INTEGER AS revenue_est_cents
                 FROM movements m
                 JOIN products p ON p.id = m.product_id
                 LEFT JOIN product_stores ps
                   ON ps.product_id = p.id AND ps.store_id = m.store_id
                WHERE m.type = 'sale' AND ${rangeM} ${storeClauseM}${simMov}
                GROUP BY p.id, p.name, p.barcode
                ORDER BY (SUM(-m.qty_delta * COALESCE(ps.price_cents, p.price_cents))
                        - SUM(-m.qty_delta * COALESCE(m.cost_cents, p.cost_cents))) DESC
                LIMIT 20`,
              params,
            ),
            pool.query(
              `SELECT COALESCE(SUM(on_hand * cost_cents), 0)::INTEGER AS value_cents,
                      COALESCE(SUM(on_hand), 0)::INTEGER AS units
                 FROM store_inventory
                ${storeId ? 'WHERE store_id = $1::uuid' : 'WHERE store_id IN (SELECT id FROM stores WHERE company_id = $1::uuid)'}`,
              [storeId ?? user.companyId],
            ),
          ]);

        const revenueCents = revenue.rows[0].revenue_cents as number;
        const cogsCents = sales.rows[0].cogs_cents as number;
        const grossProfitCents = revenueCents - cogsCents;
        const lossByType = ['shrinkage', 'waste', 'damage', 'expired', 'count-correction'].map(
          (type) => {
            const row = losses.rows.find((r) => r.type === type);
            return {
              type,
              units: (row?.units as number) ?? 0,
              valueCents: (row?.value_cents as number) ?? 0,
            };
          },
        );
        const lossValueCents = lossByType.reduce((s, l) => s + l.valueCents, 0);
        const inventoryValueCents = inventory.rows[0].value_cents as number;

        res.json({ includeSimulated,
          storeId,
          from,
          to,
          revenueCents,
          transactions: revenue.rows[0].transactions as number,
          unitsSold: sales.rows[0].units_sold as number,
          cogsCents,
          grossProfitCents,
          grossMarginPct:
            revenueCents > 0
              ? Math.round((grossProfitCents / revenueCents) * 1000) / 10
              : null,
          lossByType,
          lossUnits: lossByType.reduce((s, l) => s + l.units, 0),
          lossValueCents,
          returnUnits: returns.rows[0].units as number,
          inventoryValueCents,
          inventoryUnits: inventory.rows[0].units as number,
          // COGS over current inventory value for the period (estimate).
          turnover:
            inventoryValueCents > 0
              ? Math.round((cogsCents / inventoryValueCents) * 100) / 100
              : null,
          byProduct: byProduct.rows.map((r) => ({
            productId: r.product_id,
            name: r.name,
            barcode: r.barcode,
            unitsSold: r.units_sold,
            revenueEstCents: r.revenue_est_cents,
            cogsCents: r.cogs_cents,
            profitEstCents: r.revenue_est_cents - r.cogs_cents,
          })),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
