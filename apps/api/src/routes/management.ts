import { Router } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import nodemailer from 'nodemailer';
import { ownerOnly } from '../auth';
import { route, fail, uuid } from '../http';
import { withTransaction } from '../db';
import { barcodeSchema } from '../barcode';

const vendor = z.object({
  name: z.string().trim().min(1).max(120),
  contact: z.string().max(120).nullable().optional(),
  email: z.string().email().nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  active: z.boolean().default(true),
});
const setup = z.object({
  storeId: z.string().uuid(),
  name: z.string().trim().min(1).max(120),
  barcode: z.string().regex(/^\d{8,14}$/),
  category: z.string().max(120).default(''),
  costCents: z.number().int().min(0).max(100000000),
  priceCents: z.number().int().min(0).max(100000000),
  parQty: z.number().int().min(0).max(1000000),
  reorderPoint: z.number().int().min(0).max(1000000),
  location: z.string().max(120),
  supplierId: z.string().uuid().nullable(),
});
export interface Mail {
  to: string;
  subject: string;
  text: string;
  messageId: string;
}
export async function sendOrderEmail(mail: Mail) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_FROM)
    fail(
      503,
      'Email is not configured. Set SMTP_HOST and SMTP_FROM, or export the order and record external delivery.',
    );
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: process.env.SMTP_SECURE === 'true',
    requireTLS: process.env.SMTP_SECURE !== 'true',
    connectionTimeout: 15000,
    socketTimeout: 30000,
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
      : undefined,
  });
  try {
    const result = await transport.sendMail({
      ...mail,
      from: process.env.SMTP_FROM,
    });
    if (!result.accepted?.length)
      throw new Error('The mail server did not accept the order');
    return result.messageId;
  } finally {
    transport.close();
  }
}
async function order(pool: Pool, id: string) {
  const { rows } = await pool.query(
    `SELECT po.*,s.name AS supplier_name,s.email,st.name AS store_name,st.address FROM purchase_orders po JOIN suppliers s ON s.id=po.supplier_id JOIN stores st ON st.id=po.store_id WHERE po.id=$1`,
    [id],
  );
  if (!rows[0]) fail(404, 'Order not found');
  const lines = (
    await pool.query(
      'SELECT l.*,p.name,p.barcode FROM purchase_order_lines l JOIN products p ON p.id=l.product_id WHERE po_id=$1 ORDER BY p.name',
      [id],
    )
  ).rows;
  const p = rows[0];
  const text = [
    `Purchase order ${id}`,
    `Store: ${p.store_name}`,
    `Ship to: ${p.address ?? 'Confirm shipping address with store'}`,
    `Vendor: ${p.supplier_name}`,
    '',
    ...lines.map(
      (l) =>
        `${l.qty} x ${l.name} (UPC ${l.barcode}) @ $${(l.unit_cost_cents / 100).toFixed(2)}`,
    ),
    '',
    `Total: $${(lines.reduce((n, l) => n + l.qty * l.unit_cost_cents, 0) / 100).toFixed(2)}`,
  ].join('\n');
  return { po: p, lines, text };
}
export function managementRouter(pool: Pool, deliver = sendOrderEmail) {
  const router = Router();
  router.get(
    '/catalog',
    ownerOnly,
    route(async (_req, res) =>
      res.json(
        (
          await pool.query(
            'SELECT id,name,barcode,category,cost_cents,price_cents FROM products ORDER BY name',
          )
        ).rows,
      ),
    ),
  );
  router.patch(
    '/ordering/suppliers/:id',
    ownerOnly,
    route(async (req, res) => {
      const b = vendor.parse(req.body);
      const { rows } = await pool.query(
        'UPDATE suppliers SET name=$1,contact=$2,email=$3,phone=$4,active=$5 WHERE id=$6 RETURNING *',
        [
          b.name,
          b.contact ?? null,
          b.email ?? null,
          b.phone ?? null,
          b.active,
          uuid(req.params.id),
        ],
      );
      if (!rows[0]) fail(404, 'Supplier not found');
      res.json(rows[0]);
    }),
  );
  router.patch(
    '/products/:id',
    ownerOnly,
    route(async (req, res) => {
      const b = setup.parse(req.body),
        id = uuid(req.params.id);
      if (b.reorderPoint > b.parQty)
        fail(400, 'Reorder point cannot exceed par');
      await withTransaction(async (c) => {
        const { rows } = await c.query(
          'SELECT barcode FROM products WHERE id=$1 FOR UPDATE',
          [id],
        );
        if (!rows[0]) fail(404, 'Product not found');
        // Keep the existing sample barcodes editable; reject new invalid UPC-A check digits.
        if (b.barcode !== rows[0].barcode) barcodeSchema.parse(b.barcode);
        await c.query(
          'UPDATE products SET name=$1,barcode=$2,category=$3,cost_cents=$4,updated_at=now() WHERE id=$5',
          [b.name, b.barcode, b.category, b.costCents, id],
        );
        await c.query(
          `INSERT INTO product_stores(store_id,product_id,price_cents,par_qty,reorder_point,location,supplier_id) VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(store_id,product_id) DO UPDATE SET price_cents=EXCLUDED.price_cents,par_qty=EXCLUDED.par_qty,reorder_point=EXCLUDED.reorder_point,location=EXCLUDED.location,supplier_id=EXCLUDED.supplier_id,updated_at=now()`,
          [
            b.storeId,
            id,
            b.priceCents,
            b.parQty,
            b.reorderPoint,
            b.location,
            b.supplierId,
          ],
        );
      }, pool);
      res.json({ ok: true });
    }),
  );
  router.get(
    '/ordering/purchase-orders/:id/export',
    ownerOnly,
    route(async (req, res) => {
      const o = await order(pool, uuid(req.params.id));
      res.json({
        filename: `purchase-order-${req.params.id}.txt`,
        content: o.text,
        email: o.po.email,
      });
    }),
  );
  router.post(
    '/ordering/purchase-orders/:id/send',
    ownerOnly,
    route(async (req, res) => {
      const id = uuid(req.params.id);
      const o = await order(pool, id);
      if (!o.po.email) fail(400, 'Add a vendor email address before sending');
      if (
        deliver === sendOrderEmail &&
        (!process.env.SMTP_HOST || !process.env.SMTP_FROM)
      )
        fail(
          503,
          'Email is not configured. Export the order and use Record external delivery, or configure SMTP.',
        );
      const claim = await pool.query(
        `UPDATE purchase_orders SET delivery_status='sending',delivery_error=NULL,delivery_started_at=now() WHERE id=$1 AND status='draft' AND delivery_status IN ('not_sent','failed') RETURNING id`,
        [id],
      );
      if (!claim.rows.length)
        fail(409, 'Order is already sent or needs delivery review');
      try {
        const messageId = await deliver({
          to: o.po.email,
          subject: `Purchase order ${id} — ${o.po.store_name}`,
          text: o.text,
          messageId: `<po-${id}@vsr-inventory.local>`,
        });
        await pool.query(
          `UPDATE purchase_orders SET status='sent',sent_at=now(),delivery_status='accepted',delivery_message_id=$2 WHERE id=$1`,
          [id, messageId],
        );
        res.json({
          ok: true,
          message: 'Accepted by mail server; inbox delivery is not guaranteed.',
        });
      } catch (e) {
        await pool.query(
          `UPDATE purchase_orders SET delivery_status='review',delivery_error=$2 WHERE id=$1`,
          [
            id,
            'Delivery could not be verified. Check your mail provider before retrying.',
          ],
        );
        fail(
          502,
          'Delivery could not be verified. Review the order before retrying to avoid duplicate orders.',
        );
      }
    }),
  );
  router.post(
    '/ordering/purchase-orders/:id/delivery-review',
    ownerOnly,
    route(async (req, res) => {
      const b = z
        .object({
          delivered: z.boolean(),
          note: z.string().trim().min(5).max(500),
        })
        .parse(req.body);
      const { rows } = await pool.query(
        `UPDATE purchase_orders SET status=$2,delivery_status=$3,delivery_error=$4,sent_at=CASE WHEN $2='sent' THEN now() ELSE NULL END
   WHERE id=$1 AND status='draft' AND (delivery_status<>'sending' OR delivery_started_at<now()-interval '10 minutes') RETURNING *`,
        [
          uuid(req.params.id),
          b.delivered ? 'sent' : 'draft',
          b.delivered ? 'external' : 'failed',
          b.note,
        ],
      );
      if (!rows[0]) fail(409, 'Only draft orders can be reviewed');
      res.json(rows[0]);
    }),
  );
  router.post(
    '/ordering/purchase-orders/:id/cancel',
    ownerOnly,
    route(async (req, res) => {
      const { rows } = await pool.query(
        `UPDATE purchase_orders SET status='cancelled' WHERE id=$1 AND status='draft' AND delivery_status IN ('not_sent','failed') RETURNING *`,
        [uuid(req.params.id)],
      );
      if (!rows[0]) fail(409, 'Only an unsent draft can be cancelled');
      res.json(rows[0]);
    }),
  );
  return router;
}
