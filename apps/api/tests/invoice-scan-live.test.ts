import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { fixture } from './fixture';
import type { Server } from 'node:http';

// Live payload: cloudRead on => imageBase64 + device ocrText/ocrRows.
// Render has GOOGLE_VISION_API_KEY and no OPENAI_API_KEY, so Vision is
// the reader. Stub only the Vision HTTP call; everything else is real.
const realFetch = globalThis.fetch;
let f: Awaited<ReturnType<typeof fixture>>, server: Server, base: string;
beforeAll(async () => { f = await fixture(); server = createApp(f.pool).listen(0, "127.0.0.1"); await new Promise<void>((r) => server.once("listening", r)); base = `http://127.0.0.1:${(server.address() as { port: number }).port}`; }, 30000);
afterAll(async () => { await new Promise<void>((r) => server?.close(() => r())); await f?.db.close(); });
afterEach(() => { globalThis.fetch = realFetch; delete process.env.GOOGLE_VISION_API_KEY; delete process.env.OPENAI_API_KEY; });
async function scan(visionText: string, phoneText: string) {
  process.env.GOOGLE_VISION_API_KEY = 'test-vision-key';
  delete process.env.OPENAI_API_KEY;
  globalThis.fetch = (async (url: any, init: any) => String(url).includes("vision.googleapis.com") ? ({ ok: true, status: 200, json: async () => ({ responses: [{ fullTextAnnotation: { text: visionText } }] }) }) : realFetch(url, init)) as any;
  const r = await realFetch(base + '/api/invoices/scan', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${f.ownerToken}` }, body: JSON.stringify({ storeId: f.ids.store, imageBase64: 'data:image/jpeg;base64,/9j/4AAQ', ocrText: phoneText, ocrRows: phoneText.split('\n') }) });
  const body = await r.json(); if (r.status !== 201) console.log(JSON.stringify(body)); return { status: r.status, body };
}
describe('POST /invoices/scan live payload (Vision reader)', () => {
  it('Sam: 3 garbage Vision lines are supplemented and header is returned', async () => {
    const phone = ["SAM'S CLUB", 'Invoice 884120', '12/29/26', '345678 BASIC BX 10 78.92 78.92', '123456 PAPER TOWELS 2 19.98 39.96', 'SUBTOTAL 118.88', 'TAX 9.81', 'TOTAL 128.69'].join('\n');
    const vision = ["SAM'S CLUB", '18', 'TOB', "sam's club"].join('\n');
    const res = await scan(vision, phone);
    expect(res.status).toBe(201);
    const d = res.body;
    expect(d.invoiceDate).toBeTruthy();
    expect(d.invoiceNumber).toBeTruthy();
    expect(d.subtotalCents).toBe(11888);
    expect(d.taxCents).toBe(981);
    expect(d.totalCents).toBe(12869);
    expect(d.lines.some((l: any) => /BASIC/i.test(l.name ?? l.description ?? JSON.stringify(l)))).toBe(true);
    expect(d.lines.filter((l: any) => (l.qty ?? 0) > 0).length).toBeGreaterThanOrEqual(2);
  });
  it('7-Eleven: single junk qty0 Vision line does not survive alone', async () => {
    const phone = ['7-ELEVEN', 'Invoice 777', '12/29/26', '111111 COKE 12PK 4 5.00 20.00', '222222 PEPSI 12PK 4 5.00 20.00', 'SUBTOTAL 40.00', 'TAX 3.30', 'TOTAL 43.30'].join('\n');
    const vision = ['7-ELEVEN', 'PEPSI OUT OF STOCK 0'].join('\n');
    const res = await scan(vision, phone);
    expect(res.status).toBe(201);
    const d = res.body;
    expect(d.totalCents).toBe(4330);
    expect(d.lines.length).toBeGreaterThan(1);
    expect(d.lines.every((l: any) => (l.qty ?? 0) > 0)).toBe(true);
  });
  it('United: header returned even when many priced lines (no supplement)', async () => {
    const text = ['UNITED DISTRIBUTORS', 'Invoice U99', '12/29/26', '111111 COKE 12PK 4 5.00 20.00', '111111 COKE 12PK 4 5.00 20.00', '222222 PEPSI 12PK 4 5.00 20.00', '333333 SPRITE 12PK 2 5.00 10.00', 'SUBTOTAL 50.00', 'TAX 4.13', 'TOTAL 54.13'].join('\n');
    const res = await scan(text, text);
    expect(res.status).toBe(201);
    const d = res.body;
    expect(d.invoiceDate).toBeTruthy();
    expect(d.totalCents).toBe(5413);
    const coke = d.lines.filter((l: any) => /COKE/i.test(l.name ?? l.description ?? JSON.stringify(l)));
    expect(coke.length).toBe(1);
  });
});
