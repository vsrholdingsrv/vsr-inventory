import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { createApp } from "../src/index";
import { fixture } from "./fixture";
import type { Server } from "node:http";
let f: Awaited<ReturnType<typeof fixture>>, server: Server, base: string;
beforeAll(async () => {
  f = await fixture();
  server = createApp(f.pool).listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 30000);
afterAll(async () => {
  await new Promise<void>((r) => server?.close(() => r()));
  await f?.db.close();
});
async function call(
  path: string,
  method = "GET",
  body?: unknown,
  token = f.ownerToken,
) {
  const r = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json() };
}
it("loads every read-only back-office endpoint with the real schema", async () => {
  for (const p of [
    "/api/products",
    "/api/stores",
    "/api/dashboard/summary",
    "/api/movements",
    "/api/promotions",
    "/api/fuel/tanks",
    "/api/lottery/games",
    "/api/lottery/packs",
    "/api/ordering/suppliers",
    "/api/ordering/purchase-orders",
    "/api/ordering/suggest",
    "/api/imports/sales",
    "/api/auth/users",
    "/api/auth/audit",
    "/api/leads",
  ]) {
    const r = await call(`${p}?storeId=${f.ids.store}`);
    expect(r.status, p + JSON.stringify(r.data)).toBe(200);
  }
});
it("scopes employees when the store is omitted and rejects conflicting store selections", async () => {
  const stores = await call("/api/stores", "GET", undefined, f.employeeToken);
  expect(stores.data.map((s: { id: string }) => s.id)).toEqual([f.ids.store]);
  const r = await call("/api/movements", "GET", undefined, f.employeeToken);
  expect(r.status).toBe(200);
  expect(
    r.data.every((m: { store_id: string }) => m.store_id === f.ids.store),
  ).toBe(true);
  expect(
    (
      await call(
        `/api/movements?storeId=${f.ids.store}`,
        "POST",
        {
          storeId: f.ids.otherStore,
          productId: f.ids.product,
          type: "receive",
          qty: 1,
        },
        f.employeeToken,
      )
    ).status,
  ).toBe(400);
  expect(
    (await call(`/api/products?storeId=${f.ids.foreignStore}`)).status,
  ).toBe(404);
});
it("posts checkout with server prices and recorded revenue, and safely handles retries", async () => {
  const b = {
    storeId: f.ids.store,
    transactionId: randomUUID(),
    lines: [{ productId: f.ids.product, qty: 2 }],
  };
  const first = await call("/api/checkout", "POST", b);
  expect(first.status).toBe(200);
  expect(first.data.totalCents).toBe(398);
  expect((await call("/api/checkout", "POST", b)).data.duplicate).toBe(true);
  expect(
    (
      await call("/api/checkout", "POST", {
        ...b,
        lines: [{ productId: f.ids.product, qty: 3 }],
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await f.pool.query(
        "SELECT total_cents FROM pos_transactions WHERE store_id=$1",
        [f.ids.store],
      )
    ).rows[0].total_cents,
  ).toBe(398);
});
it("rolls back an entire invalid basket and blocks stock going negative", async () => {
  const before = (await f.pool.query("SELECT COUNT(*) FROM movements")).rows[0]
    .count;
  const r = await call("/api/checkout", "POST", {
    storeId: f.ids.store,
    transactionId: randomUUID(),
    lines: [{ productId: f.ids.product, qty: 1000 }],
  });
  expect(r.status).toBe(409);
  expect(
    (await f.pool.query("SELECT COUNT(*) FROM movements")).rows[0].count,
  ).toBe(before);
  await expect(
    f.pool.query(
      "INSERT INTO movements(store_id,product_id,type,qty_delta) VALUES($1,$2,'sale',-1000)",
      [f.ids.store, f.ids.product],
    ),
  ).rejects.toThrow("Insufficient stock");
});
it("uses actual expected stock for counts, ignoring a fabricated client expectation", async () => {
  const r = await call(
    "/api/movements/cycle-counts",
    "POST",
    {
      storeId: f.ids.store,
      productId: f.ids.product,
      expectedQty: 999,
      countedQty: 12,
      countedBy: "spoofed",
    },
    f.employeeToken,
  );
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  expect(r.data.onHand).toBe(12);
  expect(r.data.cycleCount.expected_qty).toBe(18);
  expect(r.data.cycleCount.counted_by).toBe("employee@audit.test");
});
it("refuses another company supplier and receives an order once", async () => {
  const b = {
    storeId: f.ids.store,
    supplierId: f.ids.vendor,
    lines: [{ productId: f.ids.product, qty: 3, unitCostCents: 100 }],
  };
  expect(
    (
      await call("/api/ordering/purchase-orders", "POST", {
        ...b,
        supplierId: f.ids.foreignVendor,
      })
    ).status,
  ).toBe(404);
  const r = await call("/api/ordering/purchase-orders", "POST", b);
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  const p = "/api/ordering/purchase-orders/" + r.data.id;
  expect((await call(p + "/send", "POST", {})).status).toBe(200);
  expect((await call(p + "/receive", "POST", {})).status).toBe(200);
  expect((await call(p + "/receive", "POST", {})).status).toBe(400);
});
it("records fuel deliveries and readings", async () => {
  const tank = await call("/api/fuel/tanks", "POST", {
    storeId: f.ids.store,
    grade: "Regular",
    capacityGallons: 1000,
    currentGallons: 100,
  });
  expect(tank.status).toBe(201);
  const delivery = await call("/api/fuel/deliveries", "POST", {
    storeId: f.ids.store,
    tankId: tank.data.id,
    gallons: 50,
    costCents: 20000,
  });
  expect(delivery.status, JSON.stringify(delivery.data)).toBe(201);
  expect(
    (
      await call("/api/fuel/readings", "POST", {
        tankId: tank.data.id,
        gallons: 148,
      })
    ).status,
  ).toBe(201);
  expect((await call(`/api/fuel/tanks/${tank.data.id}/history`)).status).toBe(
    200,
  );
});
it("creates, sells, and settles a lottery pack", async () => {
  const g = await call("/api/lottery/games", "POST", {
    gameNumber: "TEST",
    name: "Audit Game",
    ticketPriceCents: 100,
    ticketsPerPack: 50,
  });
  expect(g.status).toBe(201);
  const p = await call("/api/lottery/packs", "POST", {
    storeId: f.ids.store,
    gameId: g.data.id,
    packNumber: "AUDIT-1",
  });
  expect(p.status).toBe(201);
  expect(
    (await call(`/api/lottery/packs/${p.data.id}/sell`, "POST", { tickets: 2 }))
      .status,
  ).toBe(200);
  expect(
    (await call(`/api/lottery/packs/${p.data.id}/settle`, "POST", {})).status,
  ).toBe(200);
});
it("reopens unposted rows with header, discounts, printed codes and zero receipts", async () => {
  const r=await call("/api/invoices/manual","POST",{
    storeId:f.ids.store,supplier:"Review",invoiceDate:"2026-12-29",totalCents:350,
    lines:[{name:"Tea",qty:2,unitCostCents:175,discountCents:25},
      {name:"Short",qty:0,unitCostCents:0,missingPrice:true,printedCode:"00049000050103"}]
  });
  expect(r.status).toBe(201);
  const saved=await call("/api/invoices/"+r.data.id,"GET");
  expect(saved.data).toMatchObject({status:"draft",invoiceDate:"2026-12-29",totalCents:350,
    lines:[{name:"Tea",discountCents:25,confirmed:false},{qty:0,missingPrice:true,printedCode:"00049000050103",confirmed:false}]});
  expect(saved.data.raw).toBeUndefined();
});
it("keeps invoices draft-only and prevents posting confirmed lines twice", async () => {
  const r = await call("/api/invoices/manual", "POST", {
    storeId: f.ids.store,
    supplier: "Audit Vendor",
    invoiceNumber: "AUDIT-INV",
    lines: [
      {
        name: "Audit Cola",
        barcode: "049000050103",
        qty: 2,
        unitCostCents: 100,
      },
    ],
  });
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  const path = `/api/invoices/${r.data.id}/confirm`,
    body = { lineIds: r.data.lines.map((l: { id: string }) => l.id) };
  expect((await call(path, "POST", body)).status).toBe(200);
  expect((await call(path, "POST", body)).status).toBe(400);
});
it("previews, imports and deduplicates CSV sales in the real database", async () => {
  const b = {
    storeId: f.ids.store,
    filename: "audit.csv",
    csvText: "UPC,Qty,Unit Price\n049000050103,1,1.99\n",
  };
  expect((await call("/api/imports/sales/preview", "POST", b)).status).toBe(
    200,
  );
  expect((await call("/api/imports/sales", "POST", b)).status).toBe(201);
  expect((await call("/api/imports/sales", "POST", b)).status).toBe(409);
});
it("applies promotions to checkout on the server", async () => {
  const p = await call("/api/promotions", "POST", {
    storeId: f.ids.store,
    productId: f.ids.product,
    name: "Audit half off",
    type: "percent_off",
    pctOff: 50,
  });
  expect(p.status).toBe(201);
  const r = await call("/api/checkout", "POST", {
    storeId: f.ids.store,
    transactionId: randomUUID(),
    lines: [{ productId: f.ids.product, qty: 2 }],
  });
  expect(r.status).toBe(200);
  expect(r.data.totalCents).toBe(199);
  expect(r.data.discountCents).toBe(199);
});

it("blocks a conflicting UPC even on a previously matched draft without changing stock", async () => {
  const draft = await call("/api/invoices/manual", "POST", {
    storeId: f.ids.store,
    supplier: "Audit Vendor",
    invoiceNumber: "MISMATCH",
    lines: [
      {
        name: "Audit Cola",
        barcode: "999999999999",
        qty: 50,
        unitCostCents: 100,
      },
    ],
  });
  expect(draft.status).toBe(201);
  const line = draft.data.lines[0];
  expect(line.status).toBe("unmatched");
  expect(line.product_id).toBeNull();
  expect(draft.data.warnings.length).toBeGreaterThan(0);
  const confirm = () =>
    call("/api/invoices/" + draft.data.id + "/confirm", "POST", {
      lineIds: [line.id],
    });
  expect((await confirm()).status).toBe(400);
  await f.pool.query(
    "UPDATE invoice_lines SET product_id=$1, status='matched' WHERE id=$2",
    [f.ids.product, line.id],
  );
  const before = await call("/api/products?storeId=" + f.ids.store);
  const result = await confirm();
  expect(result.status).toBe(400);
  expect(result.data.error).toMatch(/barcode/);
  expect((await call("/api/products?storeId=" + f.ids.store)).data).toEqual(
    before.data,
  );
});

it("keeps checkout store-scoped, uses configured prices and resumes instead of duplicating", async () => {
  const { vi } = await import("vitest");
  const original = global.fetch;
  const storeId = f.ids.store;
  const post = (action: string, extra = {}) =>
    call("/api/billing/hosted", "POST", {
      storeId,
      action,
      plan: "core",
      ...extra,
    });
  let completed = false,
    starts = 0,
    price = "";
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fixture");
  vi.stubEnv("STRIPE_CORE_PRICE_ID", "price_core");
  vi.stubEnv("STRIPE_PRO_PRICE_ID", "price_pro");
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url).startsWith(base)) return original(url, init);
    if (!String(url).startsWith("https://api.stripe.com/"))
      throw Error("Unexpected provider");
    if (String(url).includes("billing_portal"))
      return Response.json({ url: "https://billing.stripe.com/test" });
    if (init?.method === "POST") {
      starts++;
      price =
        new URLSearchParams(String(init.body)).get("line_items[0][price]") ??
        "";
    }
    return Response.json({
      id: "cs_sample",
      client_reference_id: storeId,
      livemode: false,
      status: completed ? "complete" : "open",
      url: "https://checkout.stripe.com/test",
      customer: "cus_sample",
      subscription: completed
        ? {
            status: "active",
            items: { data: [{ price: { id: "price_core" } }] },
          }
        : null,
    });
  });
  try {
    expect(
      (await post("checkout", { storeId: f.ids.foreignStore })).status,
    ).toBe(409);
    expect((await post("checkout", { priceCents: 1 })).data.url).toContain(
      "checkout.stripe.com",
    );
    expect(price).toBe("price_core");
    expect((await post("checkout")).status).toBe(200);
    expect(starts).toBe(1);
    expect((await post("checkout", { plan: "pro" })).status).toBe(409);
    completed = true;
    expect((await post("status")).data).toMatchObject({
      status: "active",
      manage: true,
      plan: "core",
    });
    expect((await post("checkout")).status).toBe(409);
    expect((await post("portal")).data.url).toContain("billing.stripe.com");
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it("matches device OCR rows, leaves unknown UPCs unposted and rejects unreadable scans", async () => {
  const storeId = f.ids.store;
  const before = await call('/api/products?storeId=' + storeId);
  const rows = [
    "Red Bull Distribution Company Inc.", "Invoice: 2039427858",
    "RB1718 2 48 AUDIT COLA 8.4OZ LS $45.99 $2.40 $8.00 $0.00 $80.78",
    "049000050103",
    "RB249731 1 24 W PEACH 12OZ $58.71 $2.40 $8.00 $0.00 $53.11",
    "611269002706", "Units Delivered 72", "INVOICE $133.89"
  ];
  const draft = await call('/api/invoices/scan','POST',{storeId,ocrRows:rows,ocrText:rows.join('\n')});
  expect(draft.status,JSON.stringify(draft.data)).toBe(201);
  expect(draft.data.reader).toBe('phone');
  expect(draft.data.lines).toHaveLength(2);
  expect(draft.data.lines).toEqual(expect.arrayContaining([
    expect.objectContaining({qty:48,barcode:'049000050103',unit_cost_cents:168,product_id:f.ids.product}),
    expect.objectContaining({qty:24,barcode:'611269002706',unit_cost_cents:221,product_id:null}),
  ]));
  expect((await call('/api/invoices/scan','POST',{storeId,ocrText:'blur'})).status).toBe(422);
  expect((await call('/api/products?storeId='+storeId)).data).toEqual(before.data);
});
