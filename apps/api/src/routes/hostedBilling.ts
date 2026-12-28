import { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { withTransaction } from "../db";
import { appUrl, mailConfigured } from "../mailer";

export function stripeMode() {
  const key = process.env.STRIPE_SECRET_KEY ?? "";
  if (!process.env.STRIPE_CORE_PRICE_ID || !process.env.STRIPE_PRO_PRICE_ID)
    return null;
  if (key.startsWith("sk_test_")) return "test";
  return key.startsWith("sk_live_") && process.env.STRIPE_ENABLE_LIVE === "true"
    ? "live"
    : null;
}

async function stripe(
  path: string,
  fields?: Record<string, string>,
  key?: string,
) {
  const response = await fetch("https://api.stripe.com/v1/" + path, {
    method: fields ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + process.env.STRIPE_SECRET_KEY,
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: fields ? new URLSearchParams(fields) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Stripe request failed");
  const payload = z
    .object({
      id: z.string().optional(),
      status: z.string().optional(),
      client_reference_id: z.string().nullable().optional(),
      customer: z.string().nullable().optional(),
      livemode: z.boolean().optional(),
      url: z
        .string()
        .regex(/^https:\/\/(checkout|billing)\.stripe\.com\//)
        .nullable()
        .optional(),
      subscription: z
        .object({
          status: z.string(),
          items: z.object({
            data: z.array(z.object({ price: z.object({ id: z.string() }) })),
          }),
        })
        .nullable()
        .optional(),
    })
    .parse(await response.json());
  if (path.startsWith("checkout/") && (!payload.id || !payload.status))
    throw new Error("Invalid checkout");
  return payload;
}

const input = z.object({
  storeId: z.string().uuid(),
  action: z.enum(["status", "checkout", "portal"]),
  plan: z.enum(["core", "pro"]).optional(),
});

export function hostedBilling(pool: Pool) {
  const router = Router();
  router.post("/hosted", async (req, res) => {
    const parsed = input.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid billing request" });
      return;
    }
    const { storeId, action, plan } = parsed.data;
    const mode = stripeMode();
    const config = {
      mode,
      email: mailConfigured() && Boolean(process.env.MAIL_FROM),
      cloudReader: Boolean(
        process.env.OPENAI_API_KEY || process.env.GOOGLE_VISION_API_KEY,
      ),
    };
    if (!mode) {
      if (action === "status") res.json(config);
      else res.status(503).json({ error: "Online billing is not configured." });
      return;
    }
    try {
      const result = await withTransaction(async (client) => {
        const store = await client.query(
          "SELECT id FROM stores WHERE id=$1 AND company_id=$2 FOR UPDATE",
          [storeId, req.user?.companyId],
        );
        if (!store.rows.length) return { error: "Store not found" };
        const live = mode === "live";
        const [prior] = (
          await client.query(
            "SELECT * FROM hosted_checkouts WHERE store_id=$1 AND live=$2",
            [storeId, live],
          )
        ).rows;
        const session = prior
          ? await stripe(
              "checkout/sessions/" +
                encodeURIComponent(prior.session_id) +
                "?expand[]=subscription",
            )
          : null;
        if (
          session &&
          (session.client_reference_id !== storeId || session.livemode !== live)
        )
          throw new Error("Invalid session");
        const sub = session?.subscription;
        const current =
          sub && !["canceled", "incomplete_expired"].includes(sub.status);
        const back = appUrl() + "/?billing=" + storeId;
        if (action === "status") {
          const price = sub?.items?.data?.[0]?.price;
          return {
            ...config,
            status: sub?.status ?? session?.status ?? null,
            plan: price
              ? price.id === process.env.STRIPE_CORE_PRICE_ID
                ? "core"
                : price.id === process.env.STRIPE_PRO_PRICE_ID
                  ? "pro"
                  : null
              : prior?.plan,
            manage: Boolean(current),
            pending: session?.status === "open",
          };
        }
        if (action === "portal") {
          if (!current || !session?.customer)
            return { error: "No current subscription." };
          const portal = await stripe("billing_portal/sessions", {
            customer: session.customer,
            return_url: back,
          });
          return { url: portal.url };
        }
        if (!plan || current || (session?.status === "complete" && !sub))
          return {
            error: "Check your existing subscription before starting another.",
          };
        if (session?.status === "open") {
          if (prior.plan !== plan)
            return {
              error:
                "An existing checkout is open. Resume it or wait for it to expire.",
            };
          return { url: session.url };
        }
        const price =
          plan === "core"
            ? process.env.STRIPE_CORE_PRICE_ID!
            : process.env.STRIPE_PRO_PRICE_ID!;
        const checkout = await stripe(
          "checkout/sessions",
          {
            mode: "subscription",
            client_reference_id: storeId,
            "line_items[0][price]": price,
            "line_items[0][quantity]": "1",
            "subscription_data[metadata][store_id]": storeId,
            success_url: back,
            cancel_url: back,
          },
          ["vsr", storeId, price, prior?.session_id ?? "first"].join("-"),
        );
        if (!checkout.url || checkout.livemode !== live)
          throw new Error("Invalid checkout");
        await client.query(
          "INSERT INTO hosted_checkouts(store_id,live,session_id,plan) VALUES($1,$2,$3,$4) ON CONFLICT(store_id,live) DO UPDATE SET session_id=excluded.session_id,plan=excluded.plan",
          [storeId, live, checkout.id, plan],
        );
        return { url: checkout.url };
      }, pool);
      res.status("error" in result ? 409 : 200).json(result);
    } catch {
      res.status(502).json({
        error: "Could not verify Stripe billing. Refresh before trying again.",
      });
    }
  });
  return router;
}
