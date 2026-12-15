import { Router } from "express";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { withTransaction } from "../db";
import { applyPromotions } from "../promotions";
import { rowToPromotion } from "./promotions";

const schema = z.object({
  storeId: z.string().uuid(),
  transactionId: z.string().uuid(),
  lines: z
    .array(
      z.object({
        productId: z.string().uuid(),
        qty: z.number().int().positive().max(10000),
      }),
    )
    .min(1)
    .max(200),
});
const fail = (status: number, message: string): never => {
  throw Object.assign(new Error(message), { status });
};
export function checkoutRouter(pool: Pool) {
  const router = Router();
  router.post("/", async (req, res, next) => {
    try {
      const b = schema.parse(req.body),
        company = req.user!.companyId;
      const result = await withTransaction(async (client) => {
        const store = await client.query(
          "SELECT id FROM stores WHERE id=$1 AND company_id=$2 FOR UPDATE",
          [b.storeId, company],
        );
        if (!store.rows.length) fail(404, "Store not found");
        const txid = `checkout:${b.storeId}:${b.transactionId}`;
        const fingerprint = createHash("sha256")
          .update(
            JSON.stringify(
              [...b.lines].sort((a, b) =>
                a.productId.localeCompare(b.productId),
              ),
            ),
          )
          .digest("hex");
        const old = await client.query(
          "SELECT total_cents,discount_cents,request_hash FROM pos_transactions WHERE transaction_id=$1 AND store_id=$2",
          [txid, b.storeId],
        );
        if (old.rows[0]) {
          if (old.rows[0].request_hash !== fingerprint)
            fail(
              409,
              "This checkout ID was already used for a different basket",
            );
          return {
            duplicate: true,
            totalCents: old.rows[0].total_cents,
            discountCents: old.rows[0].discount_cents,
          };
        }
        const quantities = new Map<string, number>();
        for (const l of b.lines)
          quantities.set(
            l.productId,
            (quantities.get(l.productId) ?? 0) + l.qty,
          );
        const ids = [...quantities.keys()].sort();
        await client.query(
          "SELECT id FROM products WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
          [ids],
        );
        const { rows } = await client.query(
          `SELECT p.id,p.cost_cents,ps.price_cents,COALESCE((SELECT SUM(qty_delta) FROM movements m WHERE m.product_id=p.id AND m.store_id=ps.store_id),0)::integer AS on_hand FROM products p JOIN product_stores ps ON ps.product_id=p.id WHERE ps.store_id=$1 AND p.company_id=$2 AND p.id=ANY($3::uuid[])`,
          [b.storeId, company, ids],
        );
        if (rows.length !== ids.length)
          fail(400, "Every product must be stocked at the selected store");
        const products = new Map(rows.map((p) => [p.id, p]));
        for (const [id, qty] of quantities)
          if (products.get(id).on_hand < qty)
            fail(409, "Insufficient stock; no part of the sale was posted");
        const promos = await client.query(
          "SELECT * FROM promotions WHERE store_id=$1 AND active=TRUE",
          [b.storeId],
        );
        const priced = applyPromotions(
          ids.map((id) => ({
            product_id: id,
            qty: quantities.get(id)!,
            unitPriceCents: products.get(id).price_cents,
          })),
          promos.rows.map(rowToPromotion),
        );
        const totalCents = priced.reduce((n, p) => n + p.totalCents, 0),
          discountCents = priced.reduce((n, p) => n + p.discountCents, 0);
        for (const l of priced)
          await client.query(
            `INSERT INTO movements(store_id,product_id,type,qty_delta,cost_cents,note) VALUES($1,$2,'sale',$3,$4,$5)`,
            [
              b.storeId,
              l.product_id,
              -l.qty,
              products.get(l.product_id).cost_cents,
              `Simulated checkout ${b.transactionId}`,
            ],
          );
        await client.query(
          `INSERT INTO pos_transactions(transaction_id,store_id,total_cents,discount_cents,source,request_hash) VALUES($1,$2,$3,$4,'commander-simulated',$5)`,
          [txid, b.storeId, totalCents, discountCents, fingerprint],
        );
        return { duplicate: false, totalCents, discountCents };
      }, pool);
      res.json(result);
    } catch (e) {
      if (e instanceof z.ZodError) {
        res.status(400).json({ error: "Invalid basket" });
        return;
      }
      const status = (e as { status?: number }).status;
      if (status) {
        res.status(status).json({ error: (e as Error).message });
        return;
      }
      next(e);
    }
  });
  return router;
}
