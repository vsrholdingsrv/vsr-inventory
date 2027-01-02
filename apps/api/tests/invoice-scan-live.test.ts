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

describe('live winner path regressions',()=>{
 it('United: 13 clean Vision lines, phone garbled duplicates not supplemented, invoice# not total cents',async()=>{
  const amounts=[10111,20222,30333,40444,5055,6066,7077,8088,9099,11111,22222,33333,359414-10111-20222-30333-40444-5055-6066-7077-8088-9099-11111-22222-33333]; const names=['COKE','PEPSI','SPRITE','FANTA','DORITOS','LAYS','SNICKERS','TWIX','SKITTLES','GATORADE','MONSTER','RED BULL','WATER'];
  const fmt=(c:number)=>(c/100).toFixed(2);
  const vision=['UNITED DISTRIBUTORS',...amounts.map((a,i)=>`${100000+i} ${names[i]} CASE 1 ${fmt(a)} ${fmt(a)}`),'SUBTOTAL 3594.14','TOTAL 3594.14'].join('\n');
  const phone=['UNITED DISTRIBUTORS',...amounts.slice(0,7).map((a,i)=>`${900000+i} IT3M${i} C4SE 1 ${fmt(a)} ${fmt(a)}`),'TOTAL 3594.14'].join('\n');
  const res=await scan(vision,phone); expect(res.status).toBe(201);
  expect(res.body.lines).toHaveLength(13);
  expect(String(res.body.invoiceNumber??'')).not.toBe('359414');
 });
 it('7-Eleven: 4 header garbage rows dropped, items in raw extracted, total 13.40',async()=>{
  const text=['7-ELEVEN 12345','123 Main Street 1.23','555-123-4567 5.55','01/01/2027 10:30 AM 1.30','COCA COLA 20OZ 2.49','LAYS CHIPS 1.99','SNICKERS BAR 1.29','HOT DOG 3.49','COFFEE LARGE 2.99','SUBTOTAL 12.25','TAX 1.15','TOTAL 13.40'].join('\n');
  const res=await scan(text,text); expect(res.status).toBe(201);
  expect(res.body.totalCents).toBe(1340);
  expect(res.body.lines.length).toBeGreaterThanOrEqual(5);
  expect(res.body.lines.some((l:any)=>/Main Street|555|ELEVEN/i.test(l.name??l.description??''))).toBe(false);
 });
 it('Sam: savings become discount, VISA dropped, header subtotal/total corrected to net',async()=>{
  const text=["SAM'S CLUB",'123456 ITEM A 1 1187.79 1187.79','INSTANT SAVINGS -30.00','SUBTOTAL 1187.79','TOTAL 1167.79','VISA 1167.79'].join('\n');
  const res=await scan(text,text); expect(res.status).toBe(201);
  expect(res.body.lines).toHaveLength(1);
  expect(res.body.lines[0].discount_cents).toBe(3000);
  expect(res.body.subtotalCents).toBe(115779);
  expect(res.body.totalCents).toBe(116779);
 });
});
