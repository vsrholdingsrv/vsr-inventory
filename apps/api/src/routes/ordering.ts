import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { isPgForeignKeyViolation, withTransaction } from '../db';

const supplierSchema = z.object({
  name: z.string().min(1).max(120),
  contact: z.string().max(120).nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  email: z.string().email().max(120).nullable().optional(),
});

const poSchema = z.object({
  storeId: z.string().uuid(),
  supplierId: z.string().uuid(),
  lines: z
    .array(
      z.object({
        productId: z.string().uuid(),
        qty: z.number().int().positive(),
        unitCostCents: z.number().int().min(0),
      }),
    )
    .min(1),
});

export function orderingRouter(pool: Pool): Router {
  const router = Router();

  // GET /api/ordering/suppliers — all suppliers.
  router.get(
    '/suppliers',
    async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const { rows } = await pool.query(
          `SELECT * FROM suppliers ORDER BY name`,
        );
        res.json(rows);
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/ordering/suppliers — add a supplier.
  router.post(
    '/suppliers',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = supplierSchema.parse(req.body);
        const { rows } = await pool.query(
          `INSERT INTO suppliers (name, contact, phone, email)
         VALUES ($1, $2, $3, $4) RETURNING *`,
          [
            body.name,
            body.contact ?? null,
            body.phone ?? null,
            body.email ?? null,
          ],
        );
        res.status(201).json(rows[0]);
      } catch (err) {
        if (err instanceof z.ZodError) {
          res
            .status(400)
            .json({ error: 'Invalid supplier', details: err.issues });
          return;
        }
        next(err);
      }
    },
  );

  // GET /api/ordering/purchase-orders?storeId= — POs with their lines.
  router.get(
    '/purchase-orders',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const storeId = String(req.query.storeId ?? '');
        if (!storeId) {
          res.status(400).json({ error: 'storeId is required' });
          return;
        }
        const { rows } = await pool.query(
          `SELECT po.*, s.name AS supplier_name,
                COALESCE(SUM(l.qty * l.unit_cost_cents), 0)::INTEGER AS total_cost_cents,
                COUNT(l.id)::INTEGER AS line_count
           FROM purchase_orders po
           JOIN suppliers s ON s.id = po.supplier_id
           LEFT JOIN purchase_order_lines l ON l.po_id = po.id
          WHERE po.store_id = $1::uuid
          GROUP BY po.id, s.name
          ORDER BY po.created_at DESC`,
          [storeId],
        );
        res.json(rows);
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/ordering/purchase-orders/:id — one PO with its lines.
  router.get(
    '/purchase-orders/:id',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { rows: pos } = await pool.query(
          `SELECT po.*, s.name AS supplier_name FROM purchase_orders po
           JOIN suppliers s ON s.id = po.supplier_id WHERE po.id = $1::uuid`,
          [req.params.id],
        );
        if (pos.length === 0) {
          res.status(404).json({ error: 'Purchase order not found' });
          return;
        }
        const { rows: lines } = await pool.query(
          `SELECT l.*, p.name AS product_name, p.barcode
           FROM purchase_order_lines l
           JOIN products p ON p.id = l.product_id
          WHERE l.po_id = $1::uuid ORDER BY p.name`,
          [req.params.id],
        );
        res.json({ ...pos[0], lines });
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/ordering/purchase-orders — draft a PO.
  router.post(
    '/purchase-orders',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = poSchema.parse(req.body);
        const supplier = await pool.query(
          'SELECT id FROM suppliers WHERE id=$1 AND active=TRUE',
          [body.supplierId],
        );
        if (!supplier.rows[0]) {
          res.status(400).json({ error: 'Select an active supplier' });
          return;
        }
        const result = await withTransaction(async (client) => {
          const { rows: pos } = await client.query(
            `INSERT INTO purchase_orders (store_id, supplier_id) VALUES ($1, $2) RETURNING *`,
            [body.storeId, body.supplierId],
          );
          const po = pos[0];
          for (const line of body.lines) {
            await client.query(
              `INSERT INTO purchase_order_lines (po_id, product_id, qty, unit_cost_cents)
             VALUES ($1, $2, $3, $4)`,
              [po.id, line.productId, line.qty, line.unitCostCents],
            );
          }
          return po;
        }, pool);
        res.status(201).json(result);
      } catch (err) {
        if (err instanceof z.ZodError) {
          res
            .status(400)
            .json({ error: 'Invalid purchase order', details: err.issues });
          return;
        }
        if (isPgForeignKeyViolation(err)) {
          res
            .status(404)
            .json({ error: 'Store, supplier or product not found' });
          return;
        }
        next(err);
      }
    },
  );

  // POST /api/ordering/purchase-orders/:id/send — draft -> sent.
  router.post(
    '/purchase-orders/:id/send',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { rows } = await pool.query(
          `UPDATE purchase_orders SET status = 'sent', sent_at = now()
          WHERE id = $1::uuid AND status = 'draft' RETURNING *`,
          [req.params.id],
        );
        if (rows.length === 0) {
          res
            .status(404)
            .json({ error: 'Purchase order not found or not a draft' });
          return;
        }
        res.json(rows[0]);
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/ordering/purchase-orders/:id/receive — sent -> received.
  // Every line posts a 'receive' movement to the ledger at the PO's unit
  // cost, so stock and cost land together. A PO can only be received once.
  router.post(
    '/purchase-orders/:id/receive',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const result = await withTransaction(async (client) => {
          const { rows: pos } = await client.query(
            `SELECT * FROM purchase_orders WHERE id = $1::uuid FOR UPDATE`,
            [req.params.id],
          );
          if (pos.length === 0)
            throw Object.assign(new Error('Purchase order not found'), {
              status: 404,
            });
          const po = pos[0];
          if (po.status !== 'sent') {
            throw Object.assign(
              new Error(
                `Purchase order is ${po.status} — only a sent order can be received`,
              ),
              { status: 400 },
            );
          }
          const { rows: lines } = await client.query(
            `SELECT * FROM purchase_order_lines WHERE po_id = $1::uuid`,
            [req.params.id],
          );
          const movements = [];
          for (const line of [...lines].sort((a, b) =>
            a.product_id.localeCompare(b.product_id),
          )) {
            await client.query(
              'INSERT INTO product_stores(store_id,product_id,price_cents) SELECT $1,id,price_cents FROM products WHERE id=$2 ON CONFLICT DO NOTHING',
              [po.store_id, line.product_id],
            );
            const { rows } = await client.query(
              `INSERT INTO movements (store_id, product_id, type, qty_delta, cost_cents, note)
             VALUES ($1, $2, 'receive', $3, $4, $5) RETURNING *`,
              [
                po.store_id,
                line.product_id,
                line.qty,
                line.unit_cost_cents,
                `PO ${po.id.slice(0, 8)} received`,
              ],
            );
            movements.push(rows[0]);
          }
          await client.query(
            `UPDATE purchase_orders SET status = 'received', received_at = now() WHERE id = $1::uuid`,
            [req.params.id],
          );
          return {
            po: { ...po, status: 'received' },
            movements,
            receivedLines: lines.length,
          };
        }, pool);
        res.json(result);
      } catch (err) {
        const status = (err as { status?: unknown }).status;
        if (err instanceof Error && typeof status === 'number') {
          res.status(status).json({ error: err.message });
          return;
        }
        next(err);
      }
    },
  );

  // GET /api/ordering/suggest?storeId= — products at or below their
  // reorder point, with on-hand, to seed a PO from (never auto-orders).
  router.get(
    '/suggest',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const storeId = String(req.query.storeId ?? '');
        if (!storeId) {
          res.status(400).json({ error: 'storeId is required' });
          return;
        }
        const { rows } = await pool.query(
          `SELECT p.id AS product_id, p.barcode, p.name, p.cost_cents,
                ps.par_qty, ps.reorder_point,
                COALESCE(oh.on_hand, 0)::INTEGER AS on_hand,
                GREATEST(ps.par_qty - COALESCE(oh.on_hand, 0), 0)::INTEGER AS suggested_qty
           FROM product_stores ps
           JOIN products p ON p.id = ps.product_id
           LEFT JOIN store_product_on_hand oh
             ON oh.store_id = ps.store_id AND oh.product_id = ps.product_id
          WHERE ps.store_id = $1::uuid
            AND ps.reorder_point > 0
            AND COALESCE(oh.on_hand, 0) <= ps.reorder_point
          ORDER BY p.name`,
          [storeId],
        );
        res.json(rows);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
